import { randomUUID } from 'node:crypto';
import { runWithContext } from '@rasta/nest-common';
import { Prisma } from '../src/generated/prisma';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import { PrismaService, type ExtendedPrismaClient } from '../src/prisma/prisma.service';
import {
  recordApprovalRequest,
  type ApprovalReceipt,
  type ApprovalRequestPreview,
} from '../src/purchase-order/approval-request';
import { DatabaseClock } from '../src/shared/clock';
import { databaseUrl, newOrganizationId } from './helpers';

// Exercise PostgreSQL row locking and transaction rollback in a private fixture.
// This is a writer contract test. It does not certify deployment SQL.
describe('opening a purchase order approval under the RFQ lock', () => {
  const namespace = 'request_test_' + randomUUID().replaceAll('-', '');
  const identifier = Prisma.raw(namespace);
  const clock = new DatabaseClock();
  let service: PrismaService;
  let db: ExtendedPrismaClient;
  let created = false;

  beforeAll(async () => {
    const disposable = process.env.PROCUREMENT_REQUEST_TEST_DATABASE_URL;
    if (!disposable) throw new Error('Provide a disposable PostgreSQL database for request tests');
    const url = new URL(databaseUrl({ DATABASE_URL: disposable }));
    url.searchParams.set('schema', namespace);
    service = new PrismaService(url.toString());
    db = service.client;
    await db.$executeRaw`CREATE SCHEMA ${identifier}`;
    created = true;
    await db.$executeRaw`CREATE TABLE rfq (
      organization_id text, id text, PRIMARY KEY (organization_id, id))`;
    await db.$executeRaw`CREATE TABLE purchase_order_approval_request (
      organization_id text, id text, rfq_id text NOT NULL, quotation_id text NOT NULL,
      status text NOT NULL, current_step_order integer NOT NULL,
      requester jsonb NOT NULL, terms jsonb NOT NULL, policy_snapshot jsonb NOT NULL, steps jsonb NOT NULL,
      requested_at timestamptz NOT NULL, request_id text NOT NULL, correlation_id text NOT NULL,
      PRIMARY KEY (organization_id, id),
      FOREIGN KEY (organization_id, rfq_id) REFERENCES rfq (organization_id,id))`;
    await db.$executeRaw`CREATE UNIQUE INDEX one_live_request
      ON purchase_order_approval_request (organization_id, rfq_id)
      WHERE status IN ('PENDING','APPROVED','CONSUMED')`;
    await db.$executeRaw`CREATE TABLE request_audit (
      organization_id text, approval_id text, evidence jsonb NOT NULL,
      PRIMARY KEY (organization_id,approval_id),
      FOREIGN KEY (organization_id,approval_id) REFERENCES purchase_order_approval_request (organization_id,id))`;
    await db.$executeRaw`CREATE TABLE purchase_order (organization_id text, rfq_id text)`;
  });

  afterAll(async () => {
    try {
      if (created) await db.$executeRaw`DROP SCHEMA ${identifier} CASCADE`;
    } finally {
      await service?.stop();
    }
  });

  async function fixture(rfqId: string = randomUUID()) {
    const organizationId = newOrganizationId();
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
        quotationId: randomUUID(),
        revision: 1,
        supplierOrganizationId: newOrganizationId(),
        quantity: 37,
        rank: 1,
        tied: false,
        justification: null,
        unitPriceMinor: '9007199254740993',
        amountMinor: '333266372425416741',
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
    await db.$executeRaw`INSERT INTO rfq (organization_id,id) VALUES (${organizationId},${rfqId})`;

    function submit(input = preview, failAudit = false): Promise<ApprovalReceipt> {
      return runWithContext(actor, () =>
        service.transaction(async (tx) => {
          const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM rfq WHERE organization_id=${organizationId} AND id=${rfqId} FOR UPDATE`;
          expect(locked).toEqual([{ id: rfqId }]);
          return recordApprovalRequest(tx, input, {
            clock,
            async enqueueAudit(writer, audit): Promise<void> {
              expect(writer).toBe(tx);
              await writer.$executeRaw`INSERT INTO request_audit (organization_id,approval_id,evidence)
              VALUES (${organizationId},${audit.approvalId},${JSON.stringify(audit)}::jsonb)`;
              if (failAudit) throw new Error('audit failed');
            },
          });
        }),
      );
    }

    async function state() {
      const requests = await db.$queryRaw`
        SELECT id,status,current_step_order,terms,policy_snapshot,steps FROM purchase_order_approval_request
        WHERE organization_id=${organizationId} AND rfq_id=${rfqId}`;
      const audits = await db.$queryRaw`
        SELECT evidence FROM request_audit WHERE organization_id=${organizationId} AND evidence->>'rfqId'=${rfqId}`;
      const orders = await db.$queryRaw`
        SELECT rfq_id FROM purchase_order WHERE organization_id=${organizationId} AND rfq_id=${rfqId}`;
      return { requests, audits, orders };
    }
    return { submit, state, preview, actor };
  }

  it('serializes competing submissions into one frozen pending round and one price-free audit', async () => {
    const { submit, state, preview, actor } = await fixture();
    const [receipt, ...retries] = await Promise.all([submit(), submit(), submit()]);
    expect(retries).toEqual([receipt, receipt]);
    expect(await state()).toEqual({
      requests: [
        {
          id: receipt.approvalId,
          status: 'PENDING',
          current_step_order: 2,
          terms: preview.terms,
          policy_snapshot: preview.policy,
          steps: preview.steps,
        },
      ],
      audits: [
        {
          evidence: {
            ...receipt,
            action: 'REQUESTED',
            organizationId: actor.organizationId,
            rfqId: preview.terms.rfqId,
            actorId: actor.userId,
            requestId: actor.requestId,
            correlationId: actor.correlationId,
            requestedAt: expect.any(String),
          },
        },
      ],
      orders: [],
    });
  });

  it('rolls back both inserts on audit failure, allowing a clean retry', async () => {
    const f = await fixture();
    await expect(f.submit(f.preview, true)).rejects.toThrow('audit failed');
    expect(await f.state()).toEqual({ requests: [], audits: [], orders: [] });
    await f.submit();
    const state = await f.state();
    expect(state.requests).toHaveLength(1);
    expect(state.audits).toHaveLength(1);
    expect(state.orders).toEqual([]);
  });

  it('isolates identical RFQ ids and refuses foreign terms or a changed policy', async () => {
    const a = await fixture();
    const b = await fixture(a.preview.terms.rfqId);
    const first = await a.submit();
    const original = await a.state();
    await expect(b.submit(a.preview)).rejects.toMatchObject({ status: 404 });
    expect(await b.state()).toEqual({ requests: [], audits: [], orders: [] });
    await expect(b.submit()).resolves.not.toEqual(first);
    await expect(
      a.submit({ ...a.preview, policy: { ...a.preview.policy, policyVersion: 3 } }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await a.state()).toEqual(original);
  });
});
