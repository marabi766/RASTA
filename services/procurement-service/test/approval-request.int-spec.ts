import { randomUUID } from 'node:crypto';
import { eventEnvelopeSchema, quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { runWithContext } from '@rasta/nest-common';
import request from 'supertest';
import { ulid } from 'ulid';
import type { ProcurementEnv } from '../src/config/env';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import {
  recordApprovalRequest,
  type ApprovalReceipt,
  type ApprovalRequestAudit,
  type ApprovalRequestPreview,
  type EnqueueRequestAudit,
} from '../src/purchase-order/approval-request';
import { createEnqueueRequestAudit } from '../src/purchase-order/approval-request-audit';
import { rfqViewSchema } from '../src/rfq/dto';
import { ENV } from '../src/tokens';
import { actor as token, key } from './api-helpers';
import { newOrganizationId } from './helpers';
import { barrier, startRfqApi, waitForLockWaiter, type RfqHarness } from './rfq-helpers';

const AUDIT_EVENT = 'PURCHASE_ORDER_APPROVAL_ACTION';

function selector(organizationId: string) {
  return {
    authType: 'USER' as const,
    organizationId,
    organizationIds: [organizationId],
    roles: ['ORGANIZATION_ADMIN'],
    requestId: randomUUID(),
    correlationId: randomUUID(),
    startedAt: 0,
    userId: 'USR_SELECTOR',
    platformUserId: true,
    issuer: 'issuer',
    subject: 'selector',
  };
}

describe('approval audit adapter', () => {
  function fixture(
    identity: {
      userId?: string;
      platformUserId?: boolean;
      requestId?: string;
      correlationId?: string;
    } = {},
  ) {
    const actor = { ...selector(newOrganizationId()), ...identity };
    const audit: ApprovalRequestAudit = {
      action: 'REQUESTED',
      organizationId: actor.organizationId,
      rfqId: 'RFQ_' + ulid(),
      approvalId: 'POA_' + ulid(),
      actorId: actor.userId,
      requestedAt: '2026-01-01T00:00:00.000Z',
      requestId: actor.requestId,
      correlationId: actor.correlationId,
    };
    const allocate = jest.fn().mockResolvedValue([{ allocated: 7n }]);
    const create = jest
      .fn<Promise<void>, [{ data: { payload: unknown } }]>()
      .mockResolvedValue(undefined);
    const tx = {
      $queryRawUnsafe: allocate,
      outboxMessage: { create },
    } as unknown as Parameters<EnqueueRequestAudit>[0];
    const enqueue = createEnqueueRequestAudit({ SERVICE_VERSION: '1.0.0' });
    return {
      audit,
      allocate,
      create,
      write: (input: ApprovalRequestAudit) => runWithContext(actor, () => enqueue(tx, input)),
    };
  }

  it('sequences only the verified request evidence on the RFQ stream', async () => {
    const { audit, allocate, create, write } = fixture();
    await write(audit);
    expect(allocate).toHaveBeenCalledWith(expect.any(String), 'rasta.procurement.v1', audit.rfqId);
    expect(create).toHaveBeenCalledTimes(1);
    const envelope = eventEnvelopeSchema.parse(create.mock.calls[0]?.[0].data.payload);
    expect(envelope).toMatchObject({
      eventName: AUDIT_EVENT,
      streamSeq: 7,
      streamKey: audit.rfqId,
    });
    expect(envelope.payload).toStrictEqual(audit);
  });

  it.each([
    { organizationId: newOrganizationId() },
    { actorId: 'USR_' + ulid() },
    { requestId: randomUUID() },
    { correlationId: randomUUID() },
    { amountMinor: '123' },
    { supplierOrganizationId: newOrganizationId() },
    { justification: 'confidential' },
    { approvalId: 'invalid' },
  ])('refuses mismatched or unapproved fields before allocating a sequence (%#)', async (patch) => {
    const { audit, allocate, create, write } = fixture();
    await expect(write({ ...audit, ...patch })).rejects.toMatchObject({
      status: 500,
      message: 'Invalid purchase order approval evidence',
    });
    expect(allocate).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('requires a verified platform identity even if the actor field matches', async () => {
    const { audit, allocate, create, write } = fixture({ platformUserId: false });
    await expect(write(audit)).rejects.toMatchObject({ status: 403 });
    expect(allocate).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('does not enqueue without a stream position', async () => {
    const { audit, allocate, create, write } = fixture({
      userId: 'USR_' + ulid(),
      requestId: ulid(),
      correlationId: ulid(),
    });
    allocate.mockRejectedValueOnce(new Error('private database details'));
    await expect(write(audit)).rejects.toMatchObject({
      status: 500,
      message: 'Could not enqueue purchase order approval audit',
    });
    expect(allocate).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it('propagates a sanitized write failure to the transaction owner', async () => {
    const { audit, create, write } = fixture();
    create.mockRejectedValueOnce(new Error('private database details'));
    await expect(write(audit)).rejects.toMatchObject({
      status: 500,
      message: 'Could not enqueue purchase order approval audit',
    });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

// Disposable migrated PostgreSQL. Give each case fresh tenants and retain guarded history.
// This exercises the internal writer. Selection and policy evaluation supply the preview in production.
describe('opening a purchase order approval under the RFQ lock', () => {
  let h: RfqHarness;

  beforeAll(async () => {
    h = await startRfqApi();
  });

  afterAll(async () => {
    await h?.close();
  });

  async function fixture(buyerId = newOrganizationId()) {
    const { organizationId, aggregation } = await h.readyAggregation(buyerId);
    const body = h.issueBody(aggregation);
    const { id: rfqId, totalQuantity } = rfqViewSchema.parse(
      (await h.admin(organizationId).issueRfq(aggregation.id, body).expect(201)).body,
    );
    const unitPriceMinor = '9007199254740993';
    async function quote(supplierId: string) {
      await request(h.api.app.getHttpServer())
        .put('/v1/rfqs/' + rfqId + '/quotations/mine')
        .set('authorization', 'Bearer ' + token(supplierId, ['SUPPLIER']))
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
      const event = (await h.events(organizationId, 'QUOTATION_SUBMITTED')).find(
        (row) => row.rfqId === rfqId && row.supplierOrganizationId === supplierId,
      );
      return quotationSubmittedPayloadSchema.parse(event);
    }
    const { quotationId, revision, supplierOrganizationId } = await quote(
      body.invitedSupplierOrganizationIds[0]!,
    );
    const actor = selector(organizationId);
    const step = {
      authorityOrganizationId: organizationId,
      role: 'ORGANIZATION_ADMIN' as const,
      label: 'بررسی سفارش',
    };
    const steps = [
      { ...step, stepOrder: 2 },
      { ...step, stepOrder: 3 },
    ];
    const preview: ApprovalRequestPreview = {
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
        policyId: 'POP_01J00000000000000000000001',
        policyVersion: 2,
        hierarchyVersion: 1,
        steps: [{ ...step, stepOrder: 1, maxAmountMinor: '100' }, ...steps],
      },
      steps,
    };
    const enqueue = createEnqueueRequestAudit(h.api.app.get<ProcurementEnv>(ENV));
    const where = { organizationId, eventName: AUDIT_EVENT, partitionKey: rfqId };
    const outbox = () => h.api.prisma.client.outboxMessage.findMany({ where });
    const afterEnqueue = jest
      .fn<Promise<void>, [ApprovalRequestAudit]>()
      .mockResolvedValue(undefined);
    function submit(
      input = preview,
      replay?: Parameters<typeof recordApprovalRequest>[3],
      requester = actor,
    ): Promise<ApprovalReceipt> {
      return runWithContext(requester, () =>
        h.api.prisma.transaction(async (tx) => {
          const locked = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM rfq WHERE organization_id=${organizationId} AND id=${rfqId} FOR UPDATE`;
          expect(locked).toEqual([{ id: rfqId }]);
          return recordApprovalRequest(
            tx,
            input,
            {
              clock: h.clock,
              async enqueueAudit(writer, event): Promise<void> {
                expect(writer).toBe(tx);
                const pending = await writer.$queryRaw`
                  SELECT id, requested_at FROM purchase_order_approval_request
                  WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND status='PENDING'`;
                expect(pending).toEqual([
                  { id: event.approvalId, requested_at: new Date(event.requestedAt) },
                ]);
                await enqueue(writer, event);
                expect(await writer.outboxMessage.count({ where })).toBe(1);
                await afterEnqueue(event);
              },
            },
            replay,
          );
        }),
      );
    }

    async function state() {
      return h.api.prisma.client.$queryRaw`
        SELECT id,status,current_step_order,terms,policy_snapshot,steps FROM purchase_order_approval_request
        WHERE organization_id=${organizationId} AND rfq_id=${rfqId}`;
    }

    // Keep the source tenant fixed. Bypass the lookup to probe the database constraints directly.
    async function copyRequest(
      approvalId: string,
      terms: ApprovalRequestPreview['terms'],
    ): Promise<number> {
      return h.api.prisma.client.$executeRaw`
        INSERT INTO purchase_order_approval_request
          (organization_id, id, rfq_id, quotation_id, status, current_step_order,
           requester, terms, policy_snapshot, steps, requested_at, request_id, correlation_id)
        SELECT organization_id, ${'POA_' + ulid()}, ${terms.rfqId}, ${terms.quotationId}, status,
          current_step_order, requester, ${JSON.stringify(terms)}::jsonb, policy_snapshot, steps,
          requested_at, ${randomUUID()}, ${randomUUID()}
        FROM purchase_order_approval_request
        WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND id=${approvalId}`;
    }

    const secondQuote = () => quote(body.invitedSupplierOrganizationIds[1]!);
    return { submit, state, outbox, preview, actor, afterEnqueue, secondQuote, copyRequest };
  }

  it('serializes competing submissions and replays one price-free receipt', async () => {
    const { submit, state, outbox, preview, actor, afterEnqueue } = await fixture();
    const inserted = barrier();
    afterEnqueue.mockImplementationOnce(async () => {
      inserted.arrive();
      await waitForLockWaiter(h.api, /SELECT id FROM rfq WHERE organization_id=.*FOR UPDATE/i);
    });
    const retry = () => inserted.reached.then(() => submit());
    const [receipt, ...retries] = await Promise.all([submit(), retry(), retry()]);
    expect(receipt).toEqual({ approvalId: expect.stringMatching(/^POA_[0-9A-HJKMNP-TV-Z]{26}$/) });
    expect(retries).toEqual([receipt, receipt]);
    await expect(
      submit(
        preview,
        { stored: receipt, targetId: receipt.approvalId },
        {
          ...actor,
          requestId: randomUUID(),
          correlationId: randomUUID(),
        },
      ),
    ).resolves.toEqual(receipt);
    expect(await state()).toEqual([
      {
        id: receipt.approvalId,
        status: 'PENDING',
        current_step_order: 2,
        terms: preview.terms,
        policy_snapshot: preview.policy,
        steps: preview.steps,
      },
    ]);
    expect(afterEnqueue).toHaveBeenCalledTimes(1);
    const [row, ...others] = await outbox();
    expect(others).toHaveLength(0);
    const envelope = eventEnvelopeSchema.parse(row?.payload);
    expect(envelope).toMatchObject({
      eventName: AUDIT_EVENT,
      producer: 'procurement-service',
      tenantId: actor.organizationId,
      actor: { type: 'USER', id: actor.userId },
      correlationId: actor.correlationId,
      aggregateType: 'PurchaseOrderApprovalRequest',
      aggregateId: receipt.approvalId,
      streamKey: preview.terms.rfqId,
      streamSeq: expect.any(Number),
    });
    expect(row).toMatchObject({
      topic: 'rasta.procurement.v1',
      aggregateId: receipt.approvalId,
      correlationId: actor.correlationId,
      partitionKey: preview.terms.rfqId,
      streamSeq: BigInt(envelope.streamSeq!),
      createdAt: new Date(envelope.occurredAt),
      publishedAt: null,
    });
    expect(envelope.payload).toStrictEqual({
      ...receipt,
      action: 'REQUESTED',
      organizationId: actor.organizationId,
      rfqId: preview.terms.rfqId,
      actorId: actor.userId,
      requestId: actor.requestId,
      correlationId: actor.correlationId,
      requestedAt: envelope.occurredAt,
    });
    expect(afterEnqueue).toHaveBeenCalledWith(envelope.payload);
  });

  it('blocks a second live row even for a different quotation and a fresh request ID', async () => {
    const f = await fixture();
    const { quotationId, supplierOrganizationId } = await f.secondQuote();
    const { approvalId } = await f.submit();
    const original = await f.state();
    const terms = { ...f.preview.terms, quotationId, supplierOrganizationId };
    await expect(f.copyRequest(approvalId, terms)).rejects.toThrow(/Code: `23505`/);
    expect(await f.state()).toEqual(original);
    expect(f.afterEnqueue).toHaveBeenCalledTimes(1);
  });

  it('protects the frozen selection, policy, authorities and requester from runtime writes', async () => {
    const f = await fixture();
    const { approvalId } = await f.submit();
    const original = await f.state();
    const { organizationId } = f.actor;
    const db = h.api.prisma.client;
    const protectedRow = /Code: `(?:23514|42501)`/;
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_request
      SET terms=${JSON.stringify({ ...f.preview.terms, matrixDigest: 'b'.repeat(64) })}::jsonb
      WHERE organization_id=${organizationId} AND id=${approvalId}
    `).rejects.toThrow(protectedRow);
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_request
      SET policy_snapshot=jsonb_set(policy_snapshot, '{policyVersion}', '3'::jsonb)
      WHERE organization_id=${organizationId} AND id=${approvalId}
    `).rejects.toThrow(protectedRow);
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_request
      SET steps=jsonb_set(steps, '{0,label}', '"تغییر"'::jsonb)
      WHERE organization_id=${organizationId} AND id=${approvalId}
    `).rejects.toThrow(protectedRow);
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_request
      SET requester=jsonb_set(requester, '{userId}', '"USR_OTHER"'::jsonb)
      WHERE organization_id=${organizationId} AND id=${approvalId}
    `).rejects.toThrow(protectedRow);
    await expect(db.$executeRaw`
      DELETE FROM purchase_order_approval_request
      WHERE organization_id=${organizationId} AND id=${approvalId}
    `).rejects.toThrow(protectedRow);
    expect(await f.state()).toEqual(original);
    await expect(f.submit()).resolves.toEqual({ approvalId });
    expect(f.afterEnqueue).toHaveBeenCalledTimes(1);
  });

  it('rejects another RFQ’s quotation within the same buyer organization', async () => {
    const a = await fixture();
    const b = await fixture(a.actor.organizationId);
    const first = await a.submit();
    const original = await a.state();
    const { quotationId, supplierOrganizationId } = a.preview.terms;
    const terms = { ...b.preview.terms, quotationId, supplierOrganizationId };
    await expect(a.copyRequest(first.approvalId, terms)).rejects.toThrow(/Code: `23503`/);
    await expect(b.submit({ ...b.preview, terms })).rejects.toMatchObject({
      status: 500,
      message: 'Could not store purchase order approval',
    });
    expect(await b.state()).toEqual([]);
    expect(b.afterEnqueue).not.toHaveBeenCalled();
    const receipt = await b.submit();
    expect(await b.state()).toEqual([expect.objectContaining({ id: receipt.approvalId })]);
    expect(await a.state()).toEqual(original);
    expect(await a.outbox()).toEqual([expect.objectContaining({ aggregateId: first.approvalId })]);
    expect(await b.outbox()).toEqual([
      expect.objectContaining({ aggregateId: receipt.approvalId }),
    ]);
  });

  it('refuses another requester in the same tenant even with the original receipt', async () => {
    const f = await fixture();
    const stored = await f.submit();
    const other = { ...f.actor, userId: 'USR_OTHER', subject: 'other', requestId: randomUUID() };
    const replay = { stored, targetId: stored.approvalId };
    await expect(f.submit(f.preview, replay, other)).rejects.toMatchObject({ status: 409 });
    await expect(f.submit(f.preview, replay)).resolves.toStrictEqual(stored);
    expect(f.afterEnqueue).toHaveBeenCalledTimes(1);
  });

  it('rolls back both inserts when enqueue fails after writing the audit, allowing a clean retry', async () => {
    const f = await fixture();
    f.afterEnqueue.mockRejectedValueOnce(new Error('audit failed'));
    await expect(f.submit()).rejects.toThrow('audit failed');
    expect(await f.state()).toEqual([]);
    expect(await f.outbox()).toEqual([]);
    const receipt = await f.submit();
    expect(await f.outbox()).toEqual([
      expect.objectContaining({ aggregateId: receipt.approvalId }),
    ]);
    expect(await f.state()).toEqual([
      expect.objectContaining({ id: receipt.approvalId, status: 'PENDING' }),
    ]);
    expect(f.afterEnqueue).toHaveBeenCalledTimes(2);
  });

  it('refuses foreign previews, foreign replays and a changed policy without another audit', async () => {
    const a = await fixture();
    const b = await fixture();
    const first = await a.submit();
    const original = await a.state();
    await expect(b.submit(a.preview)).rejects.toMatchObject({ status: 404 });
    await expect(b.submit({ ...b.preview, policy: a.preview.policy })).rejects.toMatchObject({
      status: 404,
    });
    // Both tenant fields now agree with the caller. The database must still refuse
    // a quotation belonging to another buyer, without disclosing the foreign key.
    await expect(
      b.submit({
        ...b.preview,
        terms: { ...b.preview.terms, quotationId: a.preview.terms.quotationId },
      }),
    ).rejects.toMatchObject({ status: 500, message: 'Could not store purchase order approval' });
    const replay = { stored: first, targetId: first.approvalId };
    await expect(b.submit(b.preview, replay)).rejects.toMatchObject({ status: 409 });
    expect(await b.state()).toEqual([]);
    expect(b.afterEnqueue).not.toHaveBeenCalled();
    expect(await b.outbox()).toEqual([]);
    const second = await b.submit();
    expect(second).not.toEqual(first);
    await expect(b.submit(b.preview, replay)).rejects.toMatchObject({ status: 409 });
    await expect(
      a.submit({ ...a.preview, policy: { ...a.preview.policy, policyVersion: 3 } }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await a.state()).toEqual(original);
    expect(await b.state()).toEqual([expect.objectContaining({ id: second.approvalId })]);
    expect(await a.outbox()).toEqual([expect.objectContaining({ aggregateId: first.approvalId })]);
    expect(await b.outbox()).toEqual([expect.objectContaining({ aggregateId: second.approvalId })]);
    expect(a.afterEnqueue).toHaveBeenCalledTimes(1);
    expect(b.afterEnqueue).toHaveBeenCalledTimes(1);
  });
});
