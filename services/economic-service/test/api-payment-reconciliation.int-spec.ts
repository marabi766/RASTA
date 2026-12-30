import request from 'supertest';
import type { Server } from 'node:http';
import { createSystemContext, runUnscoped, runWithContext } from '@rasta/nest-common';
import { expectNotDisclosed, instant } from '@rasta/testing';
import { ECONOMIC_EVENTS } from '../src/events/events';
import { LedgerService } from '../src/ledger/ledger.service';
import { walletBalanceLimit } from '../src/wallet/wallet.repository';
import { WalletService } from '../src/wallet/wallet.service';
import { MockPaymentProvider, MockPaymentProviderFixtureStore } from '../src/payment/mock.provider';
import { PaymentService, type TopUpResult } from '../src/payment/payment.service';
import {
  PaymentReconciliationOperator,
  type ResolutionView,
} from '../src/payment/payment-reconciliation.operator';
import type { RefundRequest, RefundResult } from '../src/payment/provider';
import { admin, apiTenant, auditor, bearer, startApi, type ApiHarness } from './api-helpers';
import { asActor, cleanup, id } from './helpers';

/**
 * The operator path over HTTP (ADR-064 § 6, step B3): the routes, their
 * validation (evidence is mandatory and pattern-checked, Q-82), the
 * `Idempotency-Key`, the role ceiling, AUDITOR's refusal and tenant
 * isolation. The domain rules themselves — four-eyes, separation, what an
 * approval moves — are `payment-reconciliation-operator.int-spec.ts`.
 */
describe('payment reconciliation operator routes (HTTP)', () => {
  let harness: ApiHarness;
  let http: Server;

  const org = apiTenant('RECON-OP');
  const other = apiTenant('RECON-OP-OTHER');
  const queueOrg = apiTenant('RECON-QUEUE');
  const reviewOrg = apiTenant('RECON-REVIEW');
  const approvalOrg = apiTenant('RECON-APPROVAL');
  const resolver = admin(queueOrg, ['SYSTEM_ADMIN'], 'resolver');
  const queue = '/v1/payment-intents/reconciliation/escalated';
  const refunder = admin(org, ['UNION_ADMIN']);
  const alice = admin(org, ['SYSTEM_ADMIN'], 'alice');
  const bob = admin(org, ['SYSTEM_ADMIN'], 'bob');
  const mallory = admin(other, ['SYSTEM_ADMIN']);

  /** A provider whose refund takes effect and whose answer is then lost. */
  class LosingRefundProvider extends MockPaymentProvider {
    loseNextRefund = false;

    override async refund(refund: RefundRequest): Promise<RefundResult> {
      const answer = await super.refund(refund);
      if (this.loseNextRefund) {
        this.loseNextRefund = false;
        throw new Error('provider response lost');
      }
      return answer;
    }
  }
  const provider = new LosingRefundProvider();

  beforeAll(async () => {
    harness = await startApi({
      paymentProvider: provider,
      environment: { ECONOMIC_PAYMENT_RECONCILER_ENABLED: 'false' },
    });
    http = harness.app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await cleanup(harness.prisma, [org, other, queueOrg, reviewOrg, approvalOrg]);
    await harness.close();
  });

  const as = (token: string) => `Bearer ${token}`;
  const base = (intentId: string) => `/v1/payment-intents/${intentId}/reconciliation`;

  async function reviewed(intentId: string, token = alice) {
    const {
      body: { task },
    } = await request(http).get(base(intentId)).set('authorization', as(token)).expect(200);
    return {
      expectedTaskId: task.id as string,
      expectedStatus: 'ESCALATED' as const,
      expectedEscalatedAt: task.escalatedAt as string,
    };
  }

  async function escalate(
    organizationId: string,
    paymentIntentId: string,
    escalatedAt: Date,
  ): Promise<void> {
    const updated = await asActor({ organizationId }, () =>
      harness.prisma.client.paymentReconciliationTask.updateMany({
        where: { organizationId, paymentIntentId, status: 'PENDING' },
        data: { status: 'ESCALATED', escalatedAt, lastOutcome: 'PROVIDER_OUTCOME_UNKNOWN' },
      }),
    );
    expect(updated.count).toBe(1);
  }

  /** A top-up whose refund answer was lost, its task escalated to a person. */
  async function escalated(organizationId = org, at = new Date()): Promise<string> {
    const creator = admin(organizationId);
    const wallet = await request(http)
      .get('/v1/wallets/me')
      .set('authorization', as(creator))
      .expect(200);
    const topUp = await request(http)
      .post(`/v1/wallets/${wallet.body.id}/top-up`)
      .set('authorization', as(creator))
      .set('idempotency-key', id('recon-op-topup'))
      .send({ amountMinor: '700' })
      .expect(201);
    const intentId = topUp.body.paymentIntentId as string;
    provider.loseNextRefund = true;
    const lost = await request(http)
      .post(`/v1/payment-intents/${intentId}/refund`)
      .set('authorization', as(admin(organizationId, ['UNION_ADMIN'])))
      .set('idempotency-key', id('recon-op-refund'))
      .send({ reason: 'customer asked for it back' });
    expect(lost.status).toBeGreaterThanOrEqual(500);
    await escalate(organizationId, intentId, at);
    return intentId;
  }

  async function uncredited(at: Date, organizationId = queueOrg): Promise<string> {
    const creator = as(admin(organizationId));
    const wallet = await request(http)
      .get('/v1/wallets/me')
      .set('authorization', creator)
      .expect(200);
    const credit = jest
      .spyOn(harness.app.get(WalletService), 'credit')
      .mockRejectedValueOnce(walletBalanceLimit(wallet.body.id));
    try {
      provider.loseNextRefund = true;
      const failed = await request(http)
        .post(`/v1/wallets/${wallet.body.id}/top-up`)
        .set('authorization', creator)
        .set('idempotency-key', id('recon-uncredited'))
        .send({ amountMinor: '900' })
        .expect(422);
      expect(failed.body.code).toBe('BUSINESS_RULE_VIOLATION');
    } finally {
      credit.mockRestore();
      provider.loseNextRefund = false;
    }
    const task = await asActor({ organizationId }, () =>
      harness.prisma.client.paymentReconciliationTask.findFirstOrThrow({
        where: { organizationId, kind: 'UNCREDITED_REFUND', status: 'PENDING' },
      }),
    );
    await escalate(organizationId, task.paymentIntentId, at);
    return task.paymentIntentId;
  }

  it('requires a signed-in resolver, excludes auditors and rejects scope overrides and invalid paging', async () => {
    await request(http).get(queue).expect(401);
    for (const token of [
      auditor(org),
      admin(org, ['SYSTEM_ADMIN', 'AUDITOR', 'DRIVER']),
      admin(org),
      refunder,
    ]) {
      await request(http).get(queue).set('authorization', as(token)).expect(403);
    }
    for (const query of [
      { organizationId: other },
      { limit: 0 },
      { limit: 101 },
      { cursor: '' },
      { kind: '' },
      { kind: 'CAPTURE' },
      { kind: ['REFUND', 'UNCREDITED_REFUND'] },
      { awaitingReview: '1' },
      { awaitingReview: ['true', 'false'] },
    ]) {
      await request(http).get(queue).set('authorization', as(alice)).query(query).expect(400);
    }
  });

  it('pages only current tenant escalations across ties and requeue without moving holds or contacting the provider', async () => {
    const tied = new Date('2026-10-10T12:00:00.123Z');
    const older = new Date('2026-10-10T11:00:00.123Z');
    const refunds = [await escalated(queueOrg, tied), await escalated(queueOrg, tied)];
    const uncreditedId = await uncredited(older);
    const scope = { organizationId: queueOrg };
    const holds = () =>
      asActor(scope, () =>
        harness.prisma.client.walletHold.findMany({ where: scope, orderBy: { id: 'asc' } }),
      );
    const before = await holds();
    expect(before).toHaveLength(2);
    for (const reference of refunds) {
      expect(before).toContainEqual(
        expect.objectContaining({ reference, status: 'ACTIVE', amountMinor: 700n }),
      );
    }
    const tasks = await asActor(scope, () =>
      harness.prisma.client.paymentReconciliationTask.findMany({
        where: scope,
        orderBy: [{ escalatedAt: 'desc' }, { id: 'desc' }],
      }),
    );
    expect(tasks).toHaveLength(3);
    const expected = tasks.map(({ id, paymentIntentId }) => ({
      id,
      paymentIntentId,
      kind: paymentIntentId === uncreditedId ? 'UNCREDITED_REFUND' : 'REFUND',
      status: 'ESCALATED',
      attempts: 0,
      lastOutcome: 'PROVIDER_OUTCOME_UNKNOWN',
      escalatedAt: (paymentIntentId === uncreditedId ? older : tied).toISOString(),
    }));
    const first = expected[0]!;
    const list = (token = resolver) => request(http).get(queue).set('authorization', as(token));
    const calls = [
      jest.spyOn(provider, 'authorize'),
      jest.spyOn(provider, 'capture'),
      jest.spyOn(provider, 'refund'),
      jest.spyOn(provider, 'getStatus'),
      jest.spyOn(provider, 'getRefundStatus'),
    ];
    try {
      await list()
        .query({ limit: 1 })
        .expect('Cache-Control', 'no-store')
        .expect(200, {
          items: [first],
          hasMore: true,
          nextCursor: first.id,
        });
      await list()
        .query({ limit: 2, cursor: first.id })
        .expect(200, {
          items: expected.slice(1),
          hasMore: false,
          nextCursor: null,
        });
      await list()
        .query({ kind: 'UNCREDITED_REFUND', limit: 1 })
        .expect(200, { items: expected.slice(2), hasMore: false, nextCursor: null });
      await list()
        .query({ kind: 'REFUND', cursor: first.id, limit: 1 })
        .expect(200, { items: expected.slice(1, 2), hasMore: false, nextCursor: null });
      const mismatch = await list()
        .query({ kind: 'UNCREDITED_REFUND', cursor: first.id })
        .expect(400);
      await list().query({ kind: 'REFUND', cursor: expected[2]!.id }).expect(400);
      await list(mallory).expect(200, { items: [], hasMore: false, nextCursor: null });
      const foreign = await list(mallory).query({ cursor: first.id }).expect(400);
      const unknown = await list(mallory).query({ cursor: 'PRT_UNKNOWN' }).expect(400);
      expect(mismatch.body.details).toEqual(unknown.body.details);
      expect(mismatch.body.message).toBe(unknown.body.message);
      expect(foreign.body.code).toBe('VALIDATION_FAILED');
      expect(foreign.body.details).toEqual([expect.objectContaining({ path: 'cursor' })]);
      expect(foreign.body.details).toEqual(unknown.body.details);
      expect(foreign.body.message).toBe(unknown.body.message);
      expect(JSON.stringify(foreign.body)).not.toContain(first.id);

      await request(http)
        .post(`${base(first.paymentIntentId)}/requeue`)
        .set('authorization', as(resolver))
        .set('idempotency-key', id('queue-requeue'))
        .send({
          expectedTaskId: first.id,
          expectedStatus: first.status,
          expectedEscalatedAt: first.escalatedAt,
          reason: 'Provider records available again',
        })
        .expect(200);
      await list().expect(200, { items: expected.slice(1), hasMore: false, nextCursor: null });
      await list().query({ cursor: first.id }).expect(400);
      expect(await holds()).toEqual(before);
      for (const call of calls) expect(call).not.toHaveBeenCalled();
    } finally {
      for (const call of calls) call.mockRestore();
    }
  });

  const observation = {
    providerOutcome: 'DECLINED',
    evidenceReference: 'TICKET-2026-0042',
    reason: 'The provider statement shows the refund declined',
  };

  async function reviewedProposal(intentId: string, token = alice) {
    const { expectedTaskId, expectedEscalatedAt } = await reviewed(intentId, token);
    return { ...observation, expectedTaskId, expectedEscalatedAt };
  }

  it('pages only pending reviews and invalidates a rejected cursor without touching holds', async () => {
    const proposer = admin(reviewOrg, ['SYSTEM_ADMIN'], 'proposer');
    const reviewer = admin(reviewOrg, ['SYSTEM_ADMIN'], 'reviewer');
    const scope = { organizationId: reviewOrg };
    const holds = () =>
      asActor(scope, () =>
        harness.prisma.client.walletHold.findMany({ where: scope, orderBy: { id: 'asc' } }),
      );
    const list = (token = reviewer) => request(http).get(queue).set('authorization', as(token));
    const pending = (token = reviewer) =>
      list(token).query({ awaitingReview: 'true', limit: 1, kind: 'REFUND' });
    async function propose(intentId: string): Promise<ResolutionView> {
      const response = await request(http)
        .post(`${base(intentId)}/resolutions`)
        .set('authorization', as(proposer))
        .set('idempotency-key', id('review-propose'))
        .send(await reviewedProposal(intentId, proposer))
        .expect(200);
      expect(response.body.status).toBe('PENDING_APPROVAL');
      return response.body as ResolutionView;
    }

    // The newest escalation has no proposal and must not consume a page slot.
    const newest = await escalated(reviewOrg, new Date('2026-10-10T12:00:00Z'));
    const first = await propose(await escalated(reviewOrg, new Date('2026-10-10T11:00:00Z')));
    const second = await propose(await escalated(reviewOrg, new Date('2026-10-10T10:00:00Z')));
    const capture = await propose(await uncredited(new Date('2026-10-10T09:00:00Z'), reviewOrg));
    const before = await holds();
    expect(before).toHaveLength(3);
    for (const hold of before) expect(hold).toMatchObject({ status: 'ACTIVE', amountMinor: 700n });

    const all = await list().query({ awaitingReview: 'false' }).expect(200);
    expect(all.body.items).toMatchObject([
      { paymentIntentId: newest },
      { id: first.taskId },
      { id: second.taskId },
      { id: capture.taskId, kind: 'UNCREDITED_REFUND' },
    ]);
    const [, firstItem, secondItem, captureItem] = all.body.items;
    const captures = { awaitingReview: 'true', kind: 'UNCREDITED_REFUND', limit: 1 };
    const capturePage = { items: [captureItem], hasMore: false, nextCursor: null };
    await list().query(captures).expect(200, capturePage);
    await list()
      .query({ awaitingReview: 'true', cursor: second.taskId, limit: 1 })
      .expect(200, capturePage);
    await list()
      .query({ ...captures, cursor: first.taskId })
      .expect(400);
    await list(mallory)
      .query({ ...captures, cursor: capture.taskId })
      .expect(400);
    await pending().query({ cursor: capture.taskId }).expect(400);
    const lastPage = { items: [secondItem], hasMore: false, nextCursor: null };
    const firstPage = { items: [firstItem], hasMore: true, nextCursor: first.taskId };
    await pending().expect('Cache-Control', 'no-store').expect(200, firstPage);
    await pending().expect(200, firstPage);
    await pending().query({ cursor: first.taskId }).expect(200, lastPage);
    await pending(auditor(reviewOrg)).expect(403);
    await pending(admin(reviewOrg, ['SYSTEM_ADMIN', 'AUDITOR', 'DRIVER'])).expect(403);
    await pending(mallory).expect(200, { items: [], hasMore: false, nextCursor: null });
    const foreign = await pending(mallory).query({ cursor: first.taskId }).expect(400);
    expect(foreign.body.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(foreign.body)).not.toContain(first.taskId);
    expect(await holds()).toEqual(before);

    await request(http)
      .post(`${base(first.paymentIntentId)}/resolutions/${first.id}/reject`)
      .set('authorization', as(reviewer))
      .set('idempotency-key', id('review-reject'))
      .send({ reason: 'The statement is for another payment' })
      .expect(200);
    const stale = await pending().query({ cursor: first.taskId }).expect(400);
    expect(stale.body.code).toBe('VALIDATION_FAILED');
    expect(stale.body.details).toEqual(foreign.body.details);
    expect(stale.body.message).toBe(foreign.body.message);
    await pending().expect(200, lastPage);
    await list().query({ kind: 'REFUND', cursor: first.taskId }).expect(200, lastPage);
    expect(await holds()).toEqual(before);
  });

  it('proposes and approves through the routes, idempotently, naming both actors', async () => {
    const intentId = await escalated();
    const proposal = await reviewedProposal(intentId);
    const key = id('recon-op-propose');
    const proposed = await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(alice))
      .set('idempotency-key', key)
      .send(proposal)
      .expect(200);
    expect(proposed.body).toMatchObject({
      status: 'PENDING_APPROVAL',
      providerOutcome: 'DECLINED',
      evidenceReference: 'TICKET-2026-0042',
      fourEyes: true,
      decidedBy: null,
    });

    // Same key, same body: the same answer, and no second proposal.
    const replayed = await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(alice))
      .set('idempotency-key', key)
      .send(proposal)
      .expect(200);
    expect(replayed.body.id).toBe(proposed.body.id);

    // The proposer cannot approve their own.
    await request(http)
      .post(`${base(intentId)}/resolutions/${proposed.body.id}/approve`)
      .set('authorization', as(alice))
      .set('idempotency-key', id('recon-op-self'))
      .send({ reason: 'Approving my own' })
      .expect(403);

    const approved = await request(http)
      .post(`${base(intentId)}/resolutions/${proposed.body.id}/approve`)
      .set('authorization', as(bob))
      .set('idempotency-key', id('recon-op-approve'))
      .send({ reason: 'Checked the statement against the ticket' })
      .expect(200);
    expect(approved.body).toMatchObject({ status: 'APPROVED' });
    expect(approved.body.decidedBy).not.toBe(proposed.body.proposedBy);

    const view = await request(http).get(base(intentId)).set('authorization', as(bob)).expect(200);
    expect(view.body).toMatchObject({
      paymentIntentId: intentId,
      failureReason: null,
      task: { status: 'DONE', resolution: 'REFUND_DECLINED' },
      resolutions: [{ id: proposed.body.id, status: 'APPROVED' }],
    });
  });

  it('admits only one of two admins reviewing the same escalation with distinct keys', async () => {
    const intentId = await escalated();
    const review = await reviewed(intentId);
    const reason = 'Provider records available again';
    const send = (token: string, key: string, body: object) =>
      request(http)
        .post(base(intentId) + '/requeue')
        .set('authorization', as(token))
        .set('idempotency-key', key)
        .send(body);
    await send(alice, id('missing-review'), { reason }).expect(400);
    const body = { ...review, reason };
    const submissions = [alice, bob].map((token) => ({ token, key: id('requeue-race') }));
    const results = await Promise.all(submissions.map(({ token, key }) => send(token, key, body)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body.code).toBe('INVALID_STATE_TRANSITION');
    const index = results.findIndex((r) => r.status === 200);
    const { token, key } = submissions[index]!;
    const later = new Date(Date.parse(review.expectedEscalatedAt) + 1);
    await escalate(org, intentId, later);
    await send(token, key, body).expect(200, results[index]!.body);
    const changedTask = await send(token, key, {
      ...body,
      expectedTaskId: 'PRT_replacement',
    }).expect(409);
    expect(changedTask.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const next = { ...body, expectedEscalatedAt: later.toISOString() };
    const changedTime = await send(token, key, next).expect(409);
    expect(changedTime.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    await send(alice, id('stale-review'), body).expect(409);
    const detail = await request(http)
      .get(base(intentId))
      .set('authorization', as(alice))
      .expect(200);
    expect(detail.body.requeues).toHaveLength(1);
    expect(detail.body.task.status).toBe('ESCALATED');
    await send(bob, id('fresh-review'), next).expect(200);
  });

  it('requeues an escalated task, and rejects a proposal', async () => {
    const intentId = await escalated();
    const proposal = await reviewedProposal(intentId);
    const requeued = await request(http)
      .post(`${base(intentId)}/requeue`)
      .set('authorization', as(alice))
      .set('idempotency-key', id('recon-op-requeue'))
      .send({ ...(await reviewed(intentId)), reason: 'The provider has its records back' })
      .expect(200);
    expect(requeued.body).toMatchObject({
      status: 'PENDING',
      attempts: 0,
      lastOutcome: 'REQUEUED',
    });

    // Back with the reconciler, it is no person's to resolve until escalated again.
    await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(alice))
      .set('idempotency-key', id('recon-op-p-requeued'))
      .send(proposal)
      .expect(409);

    const other = await escalated();
    const proposed = await request(http)
      .post(`${base(other)}/resolutions`)
      .set('authorization', as(alice))
      .set('idempotency-key', id('recon-op-p2'))
      .send(await reviewedProposal(other))
      .expect(200);
    const rejected = await request(http)
      .post(`${base(other)}/resolutions/${proposed.body.id}/reject`)
      .set('authorization', as(bob))
      .set('idempotency-key', id('recon-op-reject'))
      .send({ reason: 'The statement is for another payment' })
      .expect(200);
    expect(rejected.body).toMatchObject({ status: 'REJECTED' });
  });

  it('refuses a proposal without evidence, with free-text evidence, or without a key', async () => {
    const intentId = await escalated();
    const proposal = await reviewedProposal(intentId);
    for (const body of [
      observation,
      { ...proposal, evidenceReference: undefined, reason: 'no evidence given' },
      { ...proposal, evidenceReference: 'see the attached statement' },
      { ...proposal, evidenceReference: '' },
      { ...proposal, providerOutcome: 'MAYBE' },
      { ...proposal, reason: '' },
      { ...proposal, extra: 'field' },
    ]) {
      const refused = await request(http)
        .post(`${base(intentId)}/resolutions`)
        .set('authorization', as(alice))
        .set('idempotency-key', id('recon-op-bad'))
        .send(body)
        .expect(400);
      expect(refused.body.code).toBe('VALIDATION_FAILED');
    }
    await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(alice))
      .send(proposal)
      .expect(400);
    await request(http)
      .post(`${base(intentId)}/requeue`)
      .set('authorization', as(alice))
      .send({ ...(await reviewed(intentId)), reason: 'no key' })
      .expect(400);
  });

  /** A SYSTEM_ADMIN token for one IdP subject; `rastaUserId` omitted = no `rasta_uid`. */
  const tokenFor = (sub: string, rastaUserId?: string, organizationId = org) =>
    bearer({
      sub,
      ...(rastaUserId ? { rastaUserId } : {}),
      organizationId,
      organizationIds: [organizationId],
      // As in admin(), give the synthetic resolver tenant membership (ADR-060).
      roles: ['SYSTEM_ADMIN', 'DRIVER'],
      username: `api-test-${sub}`,
    });

  it('treats two tokens of one subject as one person, and refuses a token without rasta_uid', async () => {
    const intentId = await escalated();
    const proposal = await reviewedProposal(intentId);
    const withUid = tokenFor('sub-carol', 'USR-APITEST-CAROL');
    const otherUid = tokenFor('sub-carol', 'USR-APITEST-CAROL-2');
    const noUid = tokenFor('sub-carol');

    // Without `rasta_uid` the guard's user id is the subject: every resolver route refuses.
    await request(http).get(queue).set('authorization', as(noUid)).expect(403);
    await request(http).get(base(intentId)).set('authorization', as(noUid)).expect(403);
    await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(noUid))
      .set('idempotency-key', id('recon-op-nouid'))
      .send(proposal)
      .expect(403);

    const proposed = await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(withUid))
      .set('idempotency-key', id('recon-op-carol'))
      .send(proposal)
      .expect(200);

    // The same subject under another platform id, or under none, cannot decide it.
    for (const token of [otherUid, noUid]) {
      for (const verb of ['approve', 'reject']) {
        await request(http)
          .post(`${base(intentId)}/resolutions/${proposed.body.id}/${verb}`)
          .set('authorization', as(token))
          .set('idempotency-key', id('recon-op-alias'))
          .send({ reason: 'Deciding my own' })
          .expect(403);
      }
    }
    const view = await request(http).get(base(intentId)).set('authorization', as(bob)).expect(200);
    expect(view.body.resolutions).toEqual([
      expect.objectContaining({ id: proposed.body.id, status: 'PENDING_APPROVAL' }),
    ]);
  });

  it('answers a replay only to the resolver who made the request', async () => {
    const intentId = await escalated();
    const proposal = await reviewedProposal(intentId);
    const key = id('recon-op-bound');
    const first = await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(alice))
      .set('idempotency-key', key)
      .send(proposal)
      .expect(200);

    // A caller outside the resolver roles is refused before any replay: no cached body.
    const outsider = await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(refunder))
      .set('idempotency-key', key)
      .send(proposal)
      .expect(403);
    expect(JSON.stringify(outsider.body)).not.toContain(first.body.id);
    expect(JSON.stringify(outsider.body)).not.toContain(proposal.evidenceReference);

    // Another resolver with the same key and body: a different request, 409, no body.
    const other = await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(bob))
      .set('idempotency-key', key)
      .send(proposal)
      .expect(409);
    expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(JSON.stringify(other.body)).not.toContain(first.body.id);

    // The original resolver still gets the original answer.
    const replayed = await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(alice))
      .set('idempotency-key', key)
      .send(proposal)
      .expect(200);
    expect(replayed.body.id).toBe(first.body.id);
  });

  const post = (path: string, token: string, key: string, body: object) =>
    request(http).post(path).set('authorization', as(token)).set('idempotency-key', key).send(body);

  it('recovers only the original requeue receipt after another resolver requeues the task', async () => {
    const intentId = await escalated();
    const command = `${base(intentId)}/requeue`;
    const path = `${command}/receipt`;
    const key = id('recon-status-requeue');
    const body = { ...(await reviewed(intentId)), reason: 'Provider records available again' };
    const detail = () =>
      request(http).get(base(intentId)).set('authorization', as(alice)).expect(200);

    await post(path, alice, key, body).expect(404);
    await post(command, alice, key, body).expect(200);
    const { task, requeues } = (await detail()).body;
    expect(requeues).toHaveLength(1);
    await escalate(org, intentId, new Date(Date.parse(body.expectedEscalatedAt) + 1));
    const later = { ...(await reviewed(intentId, bob)), reason: body.reason };
    await post(command, bob, id('later-requeue'), later).expect(200);
    const before = (await detail()).body;
    expect(before.requeues).toHaveLength(2);

    await request(http).post(path).send(body).expect(401);
    await request(http).post(path).set('authorization', as(alice)).send(body).expect(400);
    await post(path, alice, key, { ...body, organizationId: other }).expect(400);
    await post(path, alice, key, later).expect(409);
    await post(path, alice, key, { ...body, reason: 'Different request' }).expect(409);
    await post(path, alice, id('unrelated-key'), body).expect(404);
    for (const [token, status] of [
      [bob, 409],
      [refunder, 403],
      [auditor(org), 403],
      [mallory, 404],
    ] as const) {
      const denied = await post(path, token, key, body).expect(status);
      for (const value of [key, body.reason, requeues[0].id]) {
        expect(JSON.stringify(denied.body)).not.toContain(value);
      }
    }

    const proof = await post(path, alice, key, body).expect(200);
    expect(proof.headers['cache-control']).toContain('no-store');
    expect(proof.body).toStrictEqual({
      operation: 'requeue',
      submissionId: key,
      paymentIntentId: intentId,
      requeueId: requeues[0].id,
      taskId: body.expectedTaskId,
      kind: task.kind,
      taskCreatedAt: task.createdAt,
      escalatedAt: body.expectedEscalatedAt,
    });
    await post(path, alice, key, body).expect(200, proof.body);
    expect((await detail()).body).toStrictEqual(before);
  });

  it('checks lost proposal and rejection responses without creating either decision on a miss', async () => {
    const intentId = await escalated();
    const proposal = await reviewedProposal(intentId);
    const proposals = `${base(intentId)}/resolutions`;
    const proposeKey = id('recon-status-proposal');
    const rejectKey = id('recon-status-rejection');
    const decision = { reason: 'Wrong payment on this statement' };

    await post(`${proposals}/receipt`, alice, proposeKey, proposal).expect(404);
    const { body: proposed } = await post(proposals, alice, proposeKey, proposal).expect(200);
    const reject = `${proposals}/${proposed.id}/reject`;
    await post(`${reject}/receipt`, bob, rejectKey, decision).expect(404);
    const { body: rejected } = await post(reject, bob, rejectKey, decision).expect(200);

    for (const [command, actor, otherActor, key, body, operation, recordedAt] of [
      [proposals, alice, bob, proposeKey, proposal, 'propose', proposed.proposedAt],
      [reject, bob, alice, rejectKey, decision, 'reject', rejected.decidedAt],
    ] as const) {
      const path = `${command}/receipt`;
      await request(http).post(path).send(body).expect(401);
      await request(http).post(path).set('authorization', as(actor)).send(body).expect(400);
      await post(path, actor, key, { ...body, organizationId: other }).expect(400);
      await post(path, actor, key, { ...body, reason: 'conflicting reason' }).expect(409);
      await post(path, actor, id('unrelated-key'), body).expect(404);
      for (const [token, status] of [
        [otherActor, 409],
        [refunder, 403],
        [auditor(org), 403],
        [mallory, 404],
      ] as const) {
        const denied = await post(path, token, key, body).expect(status);
        for (const value of [key, proposal.evidenceReference, proposal.reason, decision.reason]) {
          expect(JSON.stringify(denied.body)).not.toContain(value);
        }
      }
      const proof = await post(path, actor, key, body).expect(200);
      expect(proof.headers['cache-control']).toContain('no-store');
      expect(proof.body).toStrictEqual({
        operation,
        submissionId: key,
        paymentIntentId: intentId,
        resolutionId: proposed.id,
        recordedAt,
      });
    }
    const view = await request(http)
      .get(base(intentId))
      .set('authorization', as(alice))
      .expect(200);
    expect(view.body.resolutions).toEqual([rejected]);
  });

  it('recovers a lost final approval only for its approver without repeating the refund', async () => {
    const organizationId = approvalOrg;
    const proposer = admin(organizationId, ['SYSTEM_ADMIN'], 'proposer');
    const approverId = 'USR-APITEST-REVIEWER';
    const approver = tokenFor('reviewer', approverId, organizationId);
    const intentId = await escalated(organizationId);
    const proposals = `${base(intentId)}/resolutions`;
    const proposal = {
      ...(await reviewedProposal(intentId, proposer)),
      providerOutcome: 'REFUNDED',
      reason: 'Fixture statement confirms the refund',
    };
    const { body: proposed } = await post(proposals, proposer, id('propose'), proposal).expect(200);
    const approve = `${proposals}/${proposed.id}/approve`;
    const receipt = `${approve}/receipt`;
    const key = id('approve');
    const missingKey = id('missing-approval');
    const decision = { reason: 'Verified the refund against the fixture statement' };

    // This tenant has just one top-up. Include both owners of each journal's postings.
    const db = harness.prisma.client;
    const clearing = harness.app.get(LedgerService).ownerOf('PAYMENT_CLEARING', organizationId);
    const snapshot = () =>
      runUnscoped('inspect fixture receipt scopes and both sides of the refund', async () => {
        const intent = await db.paymentIntent.findFirstOrThrow({
          where: { organizationId, id: intentId },
          select: { transactionId: true, status: true, simulated: true, failureReason: true },
        });
        const resolutions = await db.paymentReconciliationResolution.findMany({
          where: { organizationId, paymentIntentId: intentId },
          select: {
            id: true,
            status: true,
            decidedBy: true,
            decidedAt: true,
            decisionReason: true,
          },
        });
        const keys = await db.idempotencyKey.findMany({
          where: {
            organizationId: { in: [organizationId, other] },
            key: { in: [key, missingKey] },
          },
          select: { organizationId: true, key: true, state: true, responseStatus: true },
        });
        const resolved = await db.outboxMessage.count({
          where: {
            organizationId,
            eventName: ECONOMIC_EVENTS.PAYMENT_RECONCILIATION_RESOLVED,
            aggregateId: intentId,
          },
        });
        const journals = await db.journal.findMany({
          where: { organizationId },
          select: { id: true, transactionId: true, journalType: true, reversesId: true },
          orderBy: { id: 'asc' },
        });
        const entries = await db.ledgerEntry.findMany({
          where: {
            organizationId: { in: [organizationId, clearing] },
            journalId: { in: journals.map((journal) => journal.id) },
          },
          orderBy: { id: 'asc' },
        });
        const holds = await db.walletHold.findMany({
          where: { organizationId },
          select: {
            id: true,
            reference: true,
            referenceType: true,
            amountMinor: true,
            currency: true,
            status: true,
            placedJournalId: true,
            resolvedJournalId: true,
          },
        });
        return { intent, resolutions, keys, resolved, journals, entries, holds };
      });

    const pending = await snapshot();
    expect(pending).toMatchObject({
      resolutions: [
        {
          id: proposed.id,
          status: 'PENDING_APPROVAL',
          decidedBy: null,
          decidedAt: null,
          decisionReason: null,
        },
      ],
      keys: [],
      resolved: 0,
      holds: [
        {
          reference: intentId,
          referenceType: 'PAYMENT_REFUND',
          amountMinor: 700n,
          currency: 'IRR',
          status: 'ACTIVE',
          resolvedJournalId: null,
        },
      ],
    });
    // A refund reserves the credited balance while the second decision is pending.
    // Identify each journal by its posting, not the lexicographic order of IDs.
    expect(pending.journals).toHaveLength(2);
    const original = pending.journals.find((row) => row.journalType === 'WALLET_TOP_UP')!;
    const placed = pending.journals.find((row) => row.journalType === 'FUNDS_HELD')!;
    expect(pending.intent.transactionId).toEqual(expect.any(String));
    const transactionId = pending.intent.transactionId;
    expect(original).toMatchObject({ transactionId, reversesId: null });
    expect(placed).toMatchObject({
      transactionId,
      reversesId: null,
      id: pending.holds[0]!.placedJournalId,
    });
    await post(receipt, approver, key, decision).expect(404);
    await post(receipt, mallory, key, decision).expect(404);
    expect(await snapshot()).toStrictEqual(pending);

    // Lose the answer only after the actual decision, reversal and receipt have committed.
    const operator = harness.app.get(PaymentReconciliationOperator);
    const commit = operator.approve.bind(operator);
    const lost = jest.spyOn(operator, 'approve').mockImplementationOnce(async (...args) => {
      await commit(...args);
      throw new Error('fixture lost the final approval response');
    });
    try {
      await post(approve, approver, key, decision).expect(500);
    } finally {
      lost.mockRestore();
    }

    const committed = await snapshot();
    expect(committed.intent).toStrictEqual({
      transactionId: expect.any(String),
      status: 'REFUNDED',
      simulated: true,
      failureReason: null,
    });
    expect(committed.resolutions).toStrictEqual([
      {
        id: proposed.id,
        status: 'APPROVED',
        decidedBy: approverId,
        decidedAt: expect.any(Date),
        decisionReason: decision.reason,
      },
    ]);
    expect(committed.keys).toStrictEqual([
      { organizationId, key, state: 'COMPLETED', responseStatus: 200 },
    ]);
    expect(committed.resolved).toBe(1);
    expect(committed.journals).toHaveLength(4);
    expect(committed.intent.transactionId).toBe(transactionId);
    expect(committed.journals).toContainEqual(original);
    expect(committed.journals).toContainEqual(placed);
    const reversal = committed.journals.find((row) => row.reversesId === original.id)!;
    expect(reversal).toMatchObject({ journalType: 'REVERSAL', transactionId });
    const returned = committed.journals.find((row) => row.journalType === 'FUNDS_REFUNDED')!;
    expect(returned).toMatchObject({ transactionId, reversesId: null });
    expect(committed.holds).toStrictEqual([
      { ...pending.holds[0]!, status: 'REFUNDED', resolvedJournalId: returned.id },
    ]);

    const terms = { amountMinor: 700n, currency: 'IRR' };
    expect(pending.entries).toHaveLength(4);
    const initial = pending.entries.filter((row) => row.journalId === original.id);
    const escrow = pending.entries.filter((row) => row.journalId === placed.id);
    expect(initial).toHaveLength(2);
    expect(escrow).toHaveLength(2);
    expect(initial).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...terms, organizationId: clearing, direction: 'DEBIT' }),
        expect.objectContaining({ ...terms, organizationId, direction: 'CREDIT' }),
      ]),
    );
    const credited = initial.find((row) => row.direction === 'CREDIT')!.accountId;
    expect(escrow).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ...terms,
          organizationId,
          accountId: credited,
          direction: 'DEBIT',
        }),
        expect.objectContaining({
          ...terms,
          organizationId,
          accountId: expect.any(String),
          direction: 'CREDIT',
        }),
      ]),
    );
    expect(escrow.find((row) => row.direction === 'CREDIT')!.accountId).not.toBe(credited);
    expect(committed.entries).toHaveLength(8);
    for (const entry of pending.entries) {
      expect(committed.entries).toContainEqual(entry);
      expect(committed.entries).toContainEqual(
        expect.objectContaining({
          journalId: entry.journalId === original.id ? reversal.id : returned.id,
          accountId: entry.accountId,
          organizationId: entry.organizationId,
          amountMinor: entry.amountMinor,
          currency: entry.currency,
          direction: entry.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
        }),
      );
    }

    const recordedAt = committed.resolutions[0]!.decidedAt!.toISOString();
    await request(http).post(receipt).send(decision).expect(401);
    await request(http).post(receipt).set('authorization', as(approver)).send(decision).expect(400);
    await post(receipt, approver, key, { ...decision, organizationId: other }).expect(400);
    await post(receipt, approver, key, { reason: 'Changed evidence' }).expect(409);
    for (const [token, lookupKey, status] of [
      [approver, missingKey, 404],
      [mallory, key, 404],
      [proposer, key, 409],
      [tokenFor('different-subject', approverId, organizationId), key, 409],
      [tokenFor('reviewer', 'USR-APITEST-OTHER', organizationId), key, 409],
      [admin(organizationId, ['UNION_ADMIN']), key, 403],
      [auditor(organizationId), key, 403],
    ] as const) {
      const requestedAt = Date.now();
      const denied = await post(receipt, token, lookupKey, decision).expect(status);
      // A denial has its own timestamp. Verify only that field against the
      // request window and check every other key and value for disclosure.
      expectNotDisclosed(
        denied.body,
        [
          key,
          missingKey,
          proposal.evidenceReference,
          proposal.reason,
          decision.reason,
          approverId,
          recordedAt,
          '"recordedAt"',
          'APPROVED',
          'REFUNDED',
          '"submissionId"',
          '"resolutionId"',
          '"amountMinor"',
        ],
        { metadata: { timestamp: instant([requestedAt, Date.now()]) } },
      );
    }
    const proof = await post(receipt, approver, key, decision).expect(200);
    expect(proof.headers['cache-control']).toContain('no-store');
    expect(proof.body).toStrictEqual({
      operation: 'approve',
      submissionId: key,
      paymentIntentId: intentId,
      resolutionId: proposed.id,
      recordedAt,
    });
    const approved = {
      ...proposed,
      status: 'APPROVED',
      decidedBy: approverId,
      decidedAt: recordedAt,
      decisionReason: decision.reason,
    };
    const view = await request(http)
      .get(base(intentId))
      .set('authorization', as(approver))
      .expect(200);
    expect(view.body).toMatchObject({
      paymentIntentId: intentId,
      failureReason: null,
      task: { status: 'DONE', resolution: 'REFUNDED', resolvedBy: approverId },
    });
    expect(view.body.resolutions).toStrictEqual([approved]);
    expect(await snapshot()).toStrictEqual(committed);
    const retry = await post(approve, approver, key, decision).expect(200);
    expect(retry.body).toStrictEqual(approved);
    expect(await snapshot()).toStrictEqual(committed);
  });

  it('refuses AUDITOR and a role below the ceiling, and answers 404 across tenants', async () => {
    const intentId = await escalated();
    const proposal = await reviewedProposal(intentId);
    for (const token of [auditor(org), admin(org, ['ORGANIZATION_ADMIN'])]) {
      await request(http).get(base(intentId)).set('authorization', as(token)).expect(403);
      await request(http)
        .post(`${base(intentId)}/resolutions`)
        .set('authorization', as(token))
        .set('idempotency-key', id('recon-op-role'))
        .send(proposal)
        .expect(403);
    }

    await request(http).get(base(intentId)).set('authorization', as(mallory)).expect(404);
    await request(http)
      .post(`${base(intentId)}/resolutions`)
      .set('authorization', as(mallory))
      .set('idempotency-key', id('recon-op-iso'))
      .send(proposal)
      .expect(404);
    await request(http)
      .post(`${base(intentId)}/requeue`)
      .set('authorization', as(mallory))
      .set('idempotency-key', id('recon-op-iso-rq'))
      .send({ ...(await reviewed(intentId)), reason: 'Across tenants' })
      .expect(404);
  });
});

describe('delayed SYSTEM callback during owner top-up recovery', () => {
  const provider = new MockPaymentProvider(0, new MockPaymentProviderFixtureStore());
  const organizations: string[] = [];
  const amountMinor = '5000000';
  const unresolved = {
    code: 'BUSINESS_RULE_VIOLATION',
    details: [{ path: 'topUp', code: 'TOP_UP_UNRESOLVED' }],
  };
  let harness: ApiHarness;
  let http: Server;

  beforeAll(async () => {
    harness = await startApi({ paymentProvider: provider });
    http = harness.app.getHttpServer() as Server;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await cleanup(harness.prisma, organizations);
    await harness.close();
  });

  async function interrupt() {
    const organizationId = apiTenant('DELAY');
    const other = apiTenant('FOREIGN');
    organizations.push(organizationId, other);
    const owner = `Bearer ${admin(organizationId)}`;
    const outsider = `Bearer ${admin(other)}`;
    const wallet = () =>
      request(http).get('/v1/wallets/me').set('authorization', owner).expect(200);
    const initial = (await wallet()).body;
    const path = `/v1/wallets/${initial.id}/top-up`;
    const key = id('delayed');
    const submit = (token = owner) =>
      request(http)
        .post(path)
        .set('authorization', token)
        .set('idempotency-key', key)
        .send({ amountMinor });
    const reference = (token = owner) =>
      request(http)
        .get(`${path}/reference`)
        .set('authorization', token)
        .set('x-top-up-submission', key);
    jest.spyOn(provider, 'authorize');
    jest.spyOn(provider, 'refund');
    const capture = provider.capture.bind(provider);
    jest.spyOn(provider, 'capture').mockImplementationOnce(async (input) => {
      await capture(input);
      throw new Error('lost fixture reply');
    });
    const lost = await submit().expect(422);
    expect(lost.body).toMatchObject(unresolved);
    expect(lost.text).not.toContain('lost fixture reply');
    expect(lost.text).not.toContain(key);
    const paymentIntentId = (await reference().expect(200)).body.paymentIntentId as string;
    const status = (token = owner) =>
      request(http).get(`/v1/payment-intents/${paymentIntentId}`).set('authorization', token);
    const list = (token = owner) =>
      request(http).get('/v1/payment-intents').set('authorization', token).expect(200);
    const pending = (await status().expect(200)).body;
    expect(pending).toMatchObject({
      id: paymentIntentId,
      organizationId,
      status: 'AUTHORIZED',
      amountMinor,
      currency: 'IRR',
      simulated: true,
      transactionId: null,
      capturedAt: null,
      failureReason: null,
    });
    const providerReference = pending.providerReference as string;
    const payments = harness.app.get(PaymentService);
    const callback = (
      tenant = organizationId,
      routeTenant = organizationId,
    ): Promise<TopUpResult> =>
      runWithContext(
        createSystemContext({ organizationId: tenant, correlationId: id('callback') }),
        () =>
          payments.reconcileFixtureTopUp({
            organizationId: routeTenant,
            paymentIntentId,
            providerReference,
          }),
      );
    return {
      organizationId,
      paymentIntentId,
      providerReference,
      other,
      outsider,
      key,
      pending,
      before: BigInt(initial.ledgerBalanceMinor),
      callback,
      wallet,
      list,
      status,
      reference,
      submit,
    };
  }

  type Attempt = Awaited<ReturnType<typeof interrupt>>;

  async function raceRecovery(attempt: Attempt): Promise<{
    response: request.Response;
    late: Promise<TopUpResult>;
  }> {
    const getStatus = provider.getStatus.bind(provider);
    const lookup = jest.spyOn(provider, 'getStatus');
    await expect(attempt.callback(attempt.other)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(attempt.callback(attempt.other, attempt.other)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(lookup).not.toHaveBeenCalled();

    // Hold the real CAPTURED observation outside the transaction until HTTP recovery finishes.
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observed!: (status: string) => void;
    const ready = new Promise<string>((resolve) => {
      observed = resolve;
    });
    lookup.mockImplementationOnce(async (reference) => {
      const snapshot = await getStatus(reference);
      observed(snapshot);
      await wait;
      return snapshot;
    });

    const late = attempt.callback();
    try {
      expect(await Promise.race([ready, late])).toBe('CAPTURED');
      return { response: await attempt.submit(), late };
    } finally {
      release();
    }
  }

  async function verifyOutcome(
    attempt: Attempt,
    posted: { transactionId: string; journalId: string } | null,
  ): Promise<void> {
    const { organizationId, paymentIntentId, key, outsider } = attempt;
    expect(provider.authorize).toHaveBeenCalledTimes(1);
    expect(provider.capture).toHaveBeenCalledTimes(1);
    expect(provider.refund).toHaveBeenCalledTimes(posted ? 0 : 1);
    const balance = attempt.before + (posted ? BigInt(amountMinor) : 0n);
    expect((await attempt.wallet()).body.ledgerBalanceMinor).toBe(balance.toString());
    const payment = {
      id: paymentIntentId,
      organizationId,
      amountMinor,
      simulated: true,
      status: posted ? 'CAPTURED' : 'AUTHORIZED',
      transactionId: posted?.transactionId ?? null,
      capturedAt: posted ? expect.any(String) : null,
      failureReason: null,
    };
    expect((await attempt.status().expect(200)).body).toMatchObject(payment);
    expect((await attempt.list()).body.items).toEqual([expect.objectContaining(payment)]);
    expect((await attempt.list().query({ unresolved: true })).body.items).toEqual(
      posted ? [] : [expect.objectContaining(payment)],
    );
    expect((await attempt.list(outsider)).body.items).toEqual([]);
    for (const requestAs of [attempt.status, attempt.reference, attempt.submit]) {
      const denied = await requestAs(outsider).expect(404);
      expect(denied.text).not.toContain(attempt.providerReference);
      expect(denied.text).not.toContain(key);
      expect(denied.text).not.toContain('"amountMinor"');
      expect(denied.text).not.toContain('"receiptProof"');
    }

    const db = harness.prisma.client;
    const clearing = harness.app.get(LedgerService).ownerOf('PAYMENT_CLEARING', organizationId);
    await runUnscoped('inspect both owners of the synthetic top-up journal', async () => {
      const transactions = await db.transaction.findMany({
        where: { organizationId, sourceReference: paymentIntentId },
        select: { id: true, status: true, grossAmountMinor: true },
      });
      expect(transactions).toEqual(
        posted
          ? [{ id: posted.transactionId, status: 'SETTLED', grossAmountMinor: BigInt(amountMinor) }]
          : [],
      );
      const journals = await db.journal.findMany({
        where: { organizationId, journalType: 'WALLET_TOP_UP' },
        select: { id: true, transactionId: true },
      });
      expect(journals).toEqual(
        posted ? [{ id: posted.journalId, transactionId: posted.transactionId }] : [],
      );
      const receipts = await db.idempotencyKey.findMany({
        where: { organizationId, key },
        select: { state: true, responseStatus: true },
      });
      expect(receipts).toEqual(posted ? [{ state: 'COMPLETED', responseStatus: 201 }] : []);
      expect(
        await db.outboxMessage.count({
          where: {
            organizationId,
            eventName: ECONOMIC_EVENTS.PAYMENT_COMPLETED,
            aggregateId: paymentIntentId,
          },
        }),
      ).toBe(posted ? 1 : 0);
      expect(await db.ledgerEntry.count({ where: { organizationId } })).toBe(posted ? 1 : 0);
      if (!posted) return;
      const entries = await db.ledgerEntry.findMany({
        where: { organizationId: { in: [organizationId, clearing] }, journalId: posted.journalId },
        select: { organizationId: true, direction: true, amountMinor: true, currency: true },
      });
      const terms = { amountMinor: BigInt(amountMinor), currency: 'IRR' };
      expect(entries).toHaveLength(2);
      expect(entries).toEqual(
        expect.arrayContaining([
          { ...terms, organizationId: clearing, direction: 'DEBIT' },
          { ...terms, organizationId, direction: 'CREDIT' },
        ]),
      );
    });
  }

  it('returns the same payment and posts one balanced credit across both replays', async () => {
    const attempt = await interrupt();
    const { response, late } = await raceRecovery(attempt);
    const completed = await late;
    const { transactionId, journalId } = completed;
    if (!transactionId || !journalId) throw new Error('Missing capture evidence');
    expect(completed).toMatchObject({
      paymentIntentId: attempt.paymentIntentId,
      status: 'CAPTURED',
      amountMinor: BigInt(amountMinor),
      simulated: true,
    });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      paymentIntentId: attempt.paymentIntentId,
      status: 'CAPTURED',
      amountMinor,
      currency: 'IRR',
      simulated: true,
      transactionId,
      journalId,
      receiptProof: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await attempt.callback()).toEqual(completed);
    expect((await attempt.submit().expect(201)).body).toEqual(response.body);
    await verifyOutcome(attempt, { transactionId, journalId });
  });

  it('leaves conflicting evidence unresolved even when the callback saw CAPTURED', async () => {
    const attempt = await interrupt();
    const { paymentIntentId, providerReference, key } = attempt;
    const ledger = harness.app.get(LedgerService);
    const enqueue = ledger.enqueue.bind(ledger);
    // Refund after the actual posting and outbox write, before the owner transaction commits.
    jest.spyOn(ledger, 'enqueue').mockImplementation(async (tx, event) => {
      await enqueue(tx, event);
      if (
        event.eventName === ECONOMIC_EVENTS.PAYMENT_COMPLETED &&
        event.aggregateId === paymentIntentId
      ) {
        await provider.refund({
          paymentIntentId,
          providerReference,
          idempotencyKey: key + ':uncredited',
          amountMinor: BigInt(amountMinor),
          currency: 'IRR',
          reason: 'fixture refund',
        });
      }
    });
    const { response, late } = await raceRecovery(attempt);
    await expect(late).rejects.toMatchObject(unresolved);
    expect(await provider.getStatus(providerReference)).toBe('REFUNDED');
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject(unresolved);
    expect(response.text).not.toContain(providerReference);
    expect(response.text).not.toContain(key);
    await expect(attempt.callback()).rejects.toMatchObject(unresolved);
    expect((await attempt.submit().expect(422)).body).toMatchObject(unresolved);
    expect((await attempt.status().expect(200)).body).toEqual(attempt.pending);
    await verifyOutcome(attempt, null);
  });
});
