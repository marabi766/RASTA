import { randomUUID } from 'node:crypto';
import { quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { runWithContext } from '@rasta/nest-common';
import request from 'supertest';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import {
  recordApprovalRequest,
  type ApprovalReceipt,
  type ApprovalRequestAudit,
  type ApprovalRequestPreview,
} from '../src/purchase-order/approval-request';
import { rfqViewSchema } from '../src/rfq/dto';
import { actor as token, key } from './api-helpers';
import { newOrganizationId } from './helpers';
import { barrier, startRfqApi, waitForLockWaiter, type RfqHarness } from './rfq-helpers';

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

  async function fixture() {
    const { organizationId, aggregation } = await h.readyAggregation(newOrganizationId());
    const body = h.issueBody(aggregation);
    const { id: rfqId, totalQuantity } = rfqViewSchema.parse(
      (await h.admin(organizationId).issueRfq(aggregation.id, body).expect(201)).body,
    );
    const unitPriceMinor = '9007199254740993';
    const supplierOrganizationId = body.invitedSupplierOrganizationIds[0]!;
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
      (await h.events(organizationId, 'QUOTATION_SUBMITTED'))[0],
    );
    const actor = {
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
    const audit = jest.fn<Promise<void>, [ApprovalRequestAudit]>().mockResolvedValue(undefined);
    function submit(
      input = preview,
      replay?: Parameters<typeof recordApprovalRequest>[3],
    ): Promise<ApprovalReceipt> {
      return runWithContext(actor, () =>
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
                  SELECT id FROM purchase_order_approval_request
                  WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND status='PENDING'`;
                expect(pending).toEqual([{ id: event.approvalId }]);
                await audit(event);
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
    return { submit, state, preview, actor, audit };
  }

  it('serializes competing submissions and replays one price-free receipt', async () => {
    const { submit, state, preview, actor, audit } = await fixture();
    const inserted = barrier();
    audit.mockImplementationOnce(async () => {
      inserted.arrive();
      await waitForLockWaiter(h.api, /SELECT id FROM rfq WHERE organization_id=.*FOR UPDATE/i);
    });
    const retry = () => inserted.reached.then(() => submit());
    const [receipt, ...retries] = await Promise.all([submit(), retry(), retry()]);
    expect(receipt).toEqual({ approvalId: expect.stringMatching(/^POA_[0-9A-HJKMNP-TV-Z]{26}$/) });
    expect(retries).toEqual([receipt, receipt]);
    await expect(
      submit(preview, { stored: receipt, targetId: receipt.approvalId }),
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
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith({
      ...receipt,
      action: 'REQUESTED',
      organizationId: actor.organizationId,
      rfqId: preview.terms.rfqId,
      actorId: actor.userId,
      requestId: actor.requestId,
      correlationId: actor.correlationId,
      requestedAt: expect.any(String),
    });
  });

  it('rolls back the pending insert on audit failure, allowing a clean retry', async () => {
    const f = await fixture();
    f.audit.mockRejectedValueOnce(new Error('audit failed'));
    await expect(f.submit()).rejects.toThrow('audit failed');
    expect(await f.state()).toEqual([]);
    const receipt = await f.submit();
    expect(await f.state()).toEqual([
      expect.objectContaining({ id: receipt.approvalId, status: 'PENDING' }),
    ]);
    expect(f.audit).toHaveBeenCalledTimes(2);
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
    expect(b.audit).not.toHaveBeenCalled();
    const second = await b.submit();
    expect(second).not.toEqual(first);
    await expect(b.submit(b.preview, replay)).rejects.toMatchObject({ status: 409 });
    await expect(
      a.submit({ ...a.preview, policy: { ...a.preview.policy, policyVersion: 3 } }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await a.state()).toEqual(original);
    expect(await b.state()).toEqual([expect.objectContaining({ id: second.approvalId })]);
    expect(a.audit).toHaveBeenCalledTimes(1);
    expect(b.audit).toHaveBeenCalledTimes(1);
  });
});
