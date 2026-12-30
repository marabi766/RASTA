import request from 'supertest';
import type { Server } from 'node:http';
import { runUnscoped } from '@rasta/nest-common';
import { MockPaymentProvider } from '../src/payment/mock.provider';
import type { RefundRequest, RefundResult } from '../src/payment/provider';
import { INVALID_CURSOR_MESSAGE } from '../src/shared/cursor';
import { admin, apiTenant, startApi, type ApiHarness } from './api-helpers';
import { plantPaymentIntent, cleanup, id } from './helpers';

/**
 * A replayed top-up answers with the historical response; the current state
 * is read from the payment intent (PM ruling, round 2 on #143; docs/06 § 6.8).
 *
 * Same key, same response: the idempotency store does not re-check state,
 * by design. So a top-up that was captured, and whose refund has since been
 * left unfinished, still replays `CAPTURED` — and `GET
 * /v1/payment-intents/:id` is what says the refund is unresolved.
 */
describe('a replayed top-up and the intent behind it (HTTP)', () => {
  let harness: ApiHarness;
  let http: Server;

  const org = apiTenant('REPLAY');
  /** Its own tenant for the N1 case, so a wallet it freezes touches no other test. */
  const pendingOrg = apiTenant('PENDING');
  const historyOrg = apiTenant('HISTORY');
  const foreignOrg = apiTenant('FOREIGN');
  const asOrg = (organization = org) => `Bearer ${admin(organization)}`;
  const asPlatform = (organization = org) => `Bearer ${admin(organization, ['UNION_ADMIN'])}`;

  /** A provider whose refund takes effect and whose answer is then lost. */
  class LosingRefundProvider extends MockPaymentProvider {
    loseNextRefund = false;
    /** Runs while the provider is asked: an operator's freeze, committed meanwhile. */
    duringNextRefund: (() => Promise<unknown>) | null = null;
    asked = 0;

    override async refund(request: RefundRequest): Promise<RefundResult> {
      this.asked += 1;
      const during = this.duringNextRefund;
      this.duringNextRefund = null;
      await during?.();
      const answer = await super.refund(request);
      if (this.loseNextRefund) {
        this.loseNextRefund = false;
        throw new Error('provider response lost');
      }
      return answer;
    }
  }
  const provider = new LosingRefundProvider();

  beforeAll(async () => {
    harness = await startApi({ paymentProvider: provider });
    http = harness.app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await cleanup(harness.prisma, [org, pendingOrg, historyOrg, foreignOrg]);
    await harness.close();
  });

  async function topUp(
    key: string,
    organization = org,
    { instrument, expectedStatus = 201 }: { instrument?: string; expectedStatus?: number } = {},
  ) {
    const wallet = await request(http)
      .get('/v1/wallets/me')
      .set('authorization', asOrg(organization))
      .expect(200);
    return request(http)
      .post(`/v1/wallets/${wallet.body.id}/top-up`)
      .set('authorization', asOrg(organization))
      .set('idempotency-key', key)
      .send({ amountMinor: '4000', instrument })
      .expect(expectedStatus);
  }

  async function interruptedTopUp(
    organization: string,
    stage: 'authorize' | 'capture',
  ): Promise<string> {
    const fault = jest
      .spyOn(provider, stage)
      .mockRejectedValueOnce(new Error('provider unavailable'));
    try {
      await topUp(id(stage), organization, { expectedStatus: 500 });
      expect(fault).toHaveBeenCalledTimes(1);
      return fault.mock.calls[0]![0].paymentIntentId;
    } finally {
      fault.mockRestore();
    }
  }

  const unresolved = (authorization: string, page: { limit?: number; cursor?: string } = {}) =>
    request(http)
      .get('/v1/payment-intents')
      .set('authorization', authorization)
      .query({ unresolved: 'true', ...page });

  const pendingRefunds = (authorization: string, page: { limit?: number; cursor?: string } = {}) =>
    request(http)
      .get('/v1/payment-intents')
      .set('authorization', authorization)
      .query({ pendingRefund: 'true', ...page });

  const refundReceipt = (intentId: string, key: string, reason: string, organization = org) =>
    request(http)
      .post(`/v1/payment-intents/${intentId}/refund/receipt`)
      .set('authorization', asPlatform(organization))
      .set('idempotency-key', key)
      .send({ reason });

  async function loseRefund(organization: string, refundId: string): Promise<void> {
    provider.loseNextRefund = true;
    await request(http)
      .post(`/v1/payment-intents/${refundId}/refund`)
      .set('authorization', asPlatform(organization))
      .set('idempotency-key', id('lost-refund'))
      .send({ reason: 'lost provider response' })
      .expect(500);
  }

  it('pages only unresolved intents, even across intervening completed payments', async () => {
    const created = await interruptedTopUp(historyOrg, 'authorize');
    const settled = await topUp(id('settled'), historyOrg);
    const refundKey = id('lost');
    const captured = await topUp(refundKey, historyOrg);
    const refundId = captured.body.paymentIntentId as string;
    await loseRefund(historyOrg, refundId);
    expect((await topUp(refundKey, historyOrg)).body).toEqual(captured.body);
    const failed = await topUp(id('declined'), historyOrg, {
      instrument: 'fail:INSUFFICIENT_FUNDS',
    });
    expect(failed.body.status).toBe('FAILED');
    const authorized = await interruptedTopUp(historyOrg, 'capture');
    const newest = await topUp(id('latest'), historyOrg);
    const foreign = await interruptedTopUp(foreignOrg, 'authorize');

    const auth = asOrg(historyOrg);
    const first = await unresolved(auth, { limit: 2 }).expect(200);
    expect(first.body.items).toMatchObject([
      {
        id: authorized,
        organizationId: historyOrg,
        status: 'AUTHORIZED',
        simulated: true,
        amountMinor: '4000',
      },
      {
        id: refundId,
        organizationId: historyOrg,
        status: 'CAPTURED',
        failureReason: 'REFUND_UNKNOWN',
      },
    ]);
    const second = await unresolved(asPlatform(historyOrg), { limit: 2, cursor: refundId }).expect(
      200,
    );
    expect(second.body.items).toMatchObject([
      { id: created, organizationId: historyOrg, status: 'CREATED' },
    ]);
    const system = `Bearer ${admin(historyOrg, ['SYSTEM_ADMIN'])}`;
    await unresolved(system, { cursor: created }).expect(200, { items: [] });

    for (const cursor of [foreign, settled.body.paymentIntentId, id('missing')]) {
      const refused = await unresolved(auth, { cursor }).expect(400);
      expect(refused.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: INVALID_CURSOR_MESSAGE }],
      });
    }

    const all = await request(http)
      .get('/v1/payment-intents')
      .set('authorization', auth)
      .expect(200);
    expect(all.body.items.map((row: { id: string }) => row.id)).toEqual([
      newest.body.paymentIntentId,
      authorized,
      failed.body.paymentIntentId,
      refundId,
      settled.body.paymentIntentId,
      created,
    ]);
    await request(http)
      .get('/v1/payment-intents?unresolved=false')
      .set('authorization', auth)
      .expect(200, all.body);

    await loseRefund(historyOrg, newest.body.paymentIntentId);
    const other = await topUp(id('other'), foreignOrg);
    await loseRefund(foreignOrg, other.body.paymentIntentId);
    const latest = await pendingRefunds(auth, { limit: 1 }).expect(200);
    expect(latest.body.items).toMatchObject([
      { id: newest.body.paymentIntentId, organizationId: historyOrg },
    ]);
    const older = await pendingRefunds(auth, {
      limit: 1,
      cursor: newest.body.paymentIntentId,
    }).expect(200);
    expect(older.body.items).toMatchObject([{ id: refundId, organizationId: historyOrg }]);
    await pendingRefunds(auth, { cursor: refundId }).expect(200, { items: [] });
    for (const cursor of [
      other.body.paymentIntentId,
      created,
      authorized,
      settled.body.paymentIntentId,
    ]) {
      const refused = await pendingRefunds(auth, { cursor }).expect(400);
      expect(refused.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: INVALID_CURSOR_MESSAGE }],
      });
    }
  });

  it('keeps the filter restricted to payment history and its authorized roles', async () => {
    await request(http).get('/v1/payment-intents?unresolved=true').expect(401);
    await request(http).get('/v1/payment-intents?pendingRefund=true').expect(401);
    await pendingRefunds(asOrg()).query({ unresolved: 'true' }).expect(400);
    for (const roles of [['DRIVER'], ['AUDITOR'], ['ORGANIZATION_ADMIN', 'AUDITOR']]) {
      await pendingRefunds(`Bearer ${admin(org, roles)}`).expect(403);
      await unresolved(`Bearer ${admin(org, roles)}`).expect(403);
    }
    await request(http)
      .get('/v1/payment-intents?unresolved=invalid')
      .set('authorization', asOrg())
      .expect(400);
    await request(http)
      .get('/v1/payment-intents/reconciliation/escalated?unresolved=true')
      .set('authorization', asPlatform())
      .expect(400);
  });

  const intentOf = (paymentIntentId: string, organization = org) =>
    request(http)
      .get(`/v1/payment-intents/${paymentIntentId}`)
      .set('authorization', asOrg(organization))
      .expect(200);

  it('verifies one owned reversal after a simulated refund, replay and repeated reads', async () => {
    const first = await topUp(id('verified-top-up'));
    const { paymentIntentId, journalId, transactionId } = first.body;
    expect(first.body).toMatchObject({ status: 'CAPTURED', simulated: true });
    const key = id('verified-refund');
    const asked = provider.asked;
    const refund = () =>
      request(http)
        .post(`/v1/payment-intents/${paymentIntentId}/refund`)
        .set('authorization', asPlatform())
        .set('idempotency-key', key)
        .send({ reason: 'sample refund' })
        .expect(200);
    const { body } = await refund();
    expect(body).toMatchObject({ simulated: true, reversalJournalId: expect.any(String) });
    const check = async (): Promise<string> => {
      const detail = await intentOf(paymentIntentId);
      expect(detail.body).toMatchObject({
        id: paymentIntentId,
        status: 'REFUNDED',
        refundJournal: 'POSTED',
        refundJournalPostedAt: expect.any(String),
        amountMinor: '4000',
      });
      expect(detail.text).not.toContain(journalId);
      expect(detail.text).not.toContain(body.reversalJournalId);
      expect(detail.text).not.toContain('sample refund');
      return String(detail.body.refundJournalPostedAt);
    };
    const postedAt = await check();
    const receipt = await refundReceipt(paymentIntentId, key, 'sample refund')
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(receipt.body.reversalJournalId).toBe(body.reversalJournalId);
    expect(receipt.body).not.toHaveProperty('balances');
    await refundReceipt(paymentIntentId, key, 'different reason').expect(409);
    await refundReceipt(paymentIntentId, key, 'sample refund', foreignOrg).expect(404);
    await refundReceipt(paymentIntentId, id('missing-refund'), 'sample refund').expect(404);
    expect((await refund()).body).toEqual(body);
    expect(await check()).toBe(postedAt);
    await request(http)
      .get(`/v1/payment-intents/${paymentIntentId}`)
      .set('authorization', asPlatform(foreignOrg))
      .expect(404);
    expect(provider.asked).toBe(asked + 1);
    const reversals = await runUnscoped('verify the test tenant’s reversal after replay', () =>
      harness.prisma.client.journal.findMany({
        where: { organizationId: org, transactionId, journalType: 'REVERSAL' },
        select: { id: true, reversesId: true, postedAt: true },
      }),
    );
    expect(reversals).toEqual([
      { id: body.reversalJournalId, reversesId: journalId, postedAt: new Date(postedAt) },
    ]);
  });

  it('preserves both historical snapshots after another credit on the same wallet', async () => {
    const firstKey = id('first-credit');
    const nextKey = id('next-credit');
    const first = await topUp(firstKey);
    const next = await topUp(nextKey);
    expect(next.body.balances).not.toEqual(first.body.balances);
    expect((await topUp(firstKey)).body).toEqual(first.body);
    expect((await topUp(nextKey)).body).toEqual(next.body);
  });

  it('replays CAPTURED after a lost refund answer, while the intent reports REFUND_UNKNOWN', async () => {
    const key = id('replay-lost');
    const first = await topUp(key);
    expect(first.body).toMatchObject({ status: 'CAPTURED', simulated: true });

    provider.loseNextRefund = true;
    const lostKey = id('replay-lost-refund');
    const reason = 'the provider answer will be lost';
    const refund = await request(http)
      .post(`/v1/payment-intents/${first.body.paymentIntentId}/refund`)
      .set('authorization', asPlatform())
      .set('idempotency-key', lostKey)
      .send({ reason });
    expect(refund.status).toBeGreaterThanOrEqual(500);
    await refundReceipt(first.body.paymentIntentId, lostKey, reason).expect(404);

    // The historical response, byte for byte.
    const replay = await topUp(key);
    expect(replay.body).toEqual(first.body);

    // The current state.
    const intent = await intentOf(first.body.paymentIntentId);
    expect(intent.body).toMatchObject({
      id: first.body.paymentIntentId,
      status: 'CAPTURED',
      failureReason: 'REFUND_UNKNOWN',
    });
  });

  describe('what the caller is told when the provider refunded and the reversal waits (Codex PR-480 r2, N1)', () => {
    const NOT_SENT = 'This wallet is not active; a refund cannot take money out of it until it is';

    const setWalletStatus = (walletId: string, status: 'ACTIVE' | 'FROZEN' | 'CLOSED') =>
      runUnscoped('the suite changes the wallet status as an operator would', () =>
        harness.prisma.client.wallet.update({ where: { id: walletId }, data: { status } }),
      );

    const refund = (paymentIntentId: string, key: string) =>
      request(http)
        .post(`/v1/payment-intents/${paymentIntentId}/refund`)
        .set('authorization', asPlatform(pendingOrg))
        .set('idempotency-key', key)
        .send({ reason: 'the suite refunds' });

    /**
     * The closed refusal of a refund the provider made: a fixed text, no ids.
     * (The envelope's `path` echoes the request's own URL, intent id included.)
     */
    function expectReversalPending(
      body: Record<string, unknown>,
      intentId: string,
      walletId: string,
    ) {
      expect(body).toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        details: [
          {
            path: 'refund',
            code: 'REFUND_REVERSAL_PENDING',
            message: expect.stringContaining('provider has refunded'),
          },
        ],
      });
      expect(body.message).toBe((body.details as { message: string }[])[0]?.message);
      expect(body.message).not.toBe(NOT_SENT);
      expect(body).not.toHaveProperty('internalContext');
      expect(JSON.stringify(body)).not.toContain(walletId);
      expect(JSON.stringify([body.message, body.details])).not.toContain(intentId);
    }

    it('says "not sent" before the provider is asked, and "the provider has refunded" after', async () => {
      const first = await topUp(id('pending-topup'), pendingOrg);
      const intentId = first.body.paymentIntentId as string;
      const auth = asOrg(pendingOrg);
      await unresolved(auth).expect(200, { items: [] });
      const wallet = await request(http)
        .get('/v1/wallets/me')
        .set('authorization', asOrg(pendingOrg))
        .expect(200);
      const walletId = wallet.body.id as string;

      // Frozen before the request: refused before any hold or provider call.
      await setWalletStatus(walletId, 'FROZEN');
      const asked = provider.asked;
      const notSent = await refund(intentId, id('pending-before')).expect(422);
      expect(notSent.body).toMatchObject({ code: 'BUSINESS_RULE_VIOLATION', message: NOT_SENT });
      expect(notSent.body).not.toHaveProperty('details');
      expect(provider.asked).toBe(asked);
      expect((await intentOf(intentId, pendingOrg)).body).toMatchObject({ failureReason: null });

      // Frozen while the provider is asked: the provider refunds, the reversal waits.
      await setWalletStatus(walletId, 'ACTIVE');
      provider.duringNextRefund = () => setWalletStatus(walletId, 'FROZEN');
      const key = id('pending-during');
      const pending = await refund(intentId, key).expect(422);
      expectReversalPending(pending.body, intentId, walletId);
      expect(provider.asked).toBe(asked + 1);
      expect((await intentOf(intentId, pendingOrg)).body).toMatchObject({
        status: 'CAPTURED',
        failureReason: 'REFUNDED_NOT_REVERSED',
      });
      const waiting = await unresolved(auth).expect(200);
      await pendingRefunds(auth).expect(200, waiting.body);
      expect(waiting.body.items).toMatchObject([
        { id: intentId, failureReason: 'REFUNDED_NOT_REVERSED' },
      ]);

      // Every later attempt while it stays inactive — same key or a new one,
      // the wallet now closed — says the same, and asks the provider nothing.
      expectReversalPending((await refund(intentId, key).expect(422)).body, intentId, walletId);
      await setWalletStatus(walletId, 'CLOSED');
      expectReversalPending(
        (await refund(intentId, id('pending-later')).expect(422)).body,
        intentId,
        walletId,
      );
      expect(provider.asked).toBe(asked + 1);

      // Active again: the retry records the reversal, without the provider.
      await setWalletStatus(walletId, 'ACTIVE');
      const receipt = () => refundReceipt(intentId, key, 'the suite refunds', pendingOrg);
      await receipt().expect(404);
      expect((await intentOf(intentId, pendingOrg)).body.failureReason).toBe(
        'REFUNDED_NOT_REVERSED',
      );
      const done = await refund(intentId, key).expect(200);
      expect((await receipt().expect(200)).body.reversalJournalId).toBe(
        done.body.reversalJournalId,
      );
      expect(done.body).toMatchObject({
        paymentIntentId: intentId,
        reversalJournalId: expect.any(String),
      });
      expect(provider.asked).toBe(asked + 1);
      expect((await intentOf(intentId, pendingOrg)).body).toMatchObject({
        status: 'REFUNDED',
        failureReason: null,
      });
      await unresolved(auth).expect(200, { items: [] });
      await pendingRefunds(auth).expect(200, { items: [] });
      await pendingRefunds(auth, { cursor: intentId }).expect(400);
      await unresolved(auth, { cursor: intentId }).expect(400);
    });
  });

  it.each(['REFUNDED_NOT_REVERSED', 'REFUND_DECLINED_RELEASE_PENDING', 'REFUND_REQUESTED'])(
    'replays CAPTURED while the intent reports %s',
    async (marker) => {
      // Each marker is produced for real in payment-unknown-outcome.int-spec.ts;
      // here it is written directly so only the read path is under test.
      const key = id(`replay-${marker.toLowerCase()}`);
      const first = await topUp(key);
      await plantPaymentIntent(
        'UPDATE payment_intent SET failure_reason = $2 WHERE id = $1 AND organization_id = $3',
        first.body.paymentIntentId,
        marker,
        org,
      );

      const replay = await topUp(key);
      expect(replay.body).toEqual(first.body);
      expect((await intentOf(first.body.paymentIntentId)).body).toMatchObject({
        status: 'CAPTURED',
        failureReason: marker,
      });
      const current = await unresolved(asOrg()).expect(200);
      const filtered = await pendingRefunds(asOrg()).expect(200);
      expect(filtered.body.items).toContainEqual(
        expect.objectContaining({ id: first.body.paymentIntentId, failureReason: marker }),
      );
      expect(current.body.items).toContainEqual(
        expect.objectContaining({ id: first.body.paymentIntentId, failureReason: marker }),
      );
    },
  );
});
