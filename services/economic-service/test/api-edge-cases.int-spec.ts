import { ulid } from 'ulid';
import request from 'supertest';
import type { Server } from 'node:http';
import { runUnscoped } from '@rasta/nest-common';
import { admin, apiTenant, internalToken, startApi, type ApiHarness } from './api-helpers';
import { cleanup, id, ITEST_REWARD_PROFILE, ORDER_HOLD_DEADLINE } from './helpers';
import { seedHeldOrder } from './historical-order';

/**
 * The decisions that only happen at the edges.
 *
 * Everything here is a branch that changes a financial outcome and that a
 * happy path never reaches: a rate with a floor and a ceiling, a rule closed
 * before it opened, a refund of money that has since been spent, a hold placed
 * on a frozen wallet, a page of results after the first.
 *
 * They are grouped by the decision rather than by the file, because that is
 * how they fail: "the ceiling was not applied" is one defect whether it
 * originates in the rule engine, the service or the schema.
 */
describe('economic edge cases', () => {
  let harness: ApiHarness;
  let http: Server;

  const org = apiTenant('EDGE-A');
  const payee = apiTenant('EDGE-B');
  const frozen = apiTenant('EDGE-FROZEN');

  const asOrg = () => `Bearer ${admin(org)}`;
  const asPayee = () => `Bearer ${admin(payee)}`;
  const asSystem = () => `Bearer ${admin(org, ['SYSTEM_ADMIN'])}`;
  const asPlatform = () => `Bearer ${admin(org, ['UNION_ADMIN'])}`;

  async function fund(token: string, amountMinor: string): Promise<string> {
    const wallet = await request(http).get('/v1/wallets/me').set('authorization', token);
    await request(http)
      .post(`/v1/wallets/${wallet.body.id}/top-up`)
      .set('authorization', token)
      .set('idempotency-key', id('edge-fund'))
      .send({ amountMinor })
      .expect(201);
    return wallet.body.id;
  }

  beforeAll(async () => {
    harness = await startApi({ environment: { RASTA_PROVINCE_PROFILE: ITEST_REWARD_PROFILE } });
    http = harness.app.getHttpServer() as Server;
    await fund(asOrg(), '80000000');
    await request(http).get('/v1/wallets/me').set('authorization', asPayee()).expect(200);
  });

  afterAll(async () => {
    await cleanup(harness.prisma, [org, payee, frozen]);
    await harness.close();
  });

  describe('grouped purchase order origination with RFQ enabled', () => {
    const financialState = () =>
      runUnscoped('compare the two test organizations across each refusal', async () => {
        const db = harness.prisma.client;
        const where = { organizationId: { in: [org, payee] } };
        const orderBy = { id: 'asc' as const };
        return {
          wallets: await db.wallet.findMany({
            where,
            orderBy,
            select: {
              id: true,
              ledgerBalanceMinor: true,
              availableBalanceMinor: true,
              pendingBalanceMinor: true,
            },
          }),
          transactions: await db.transaction.findMany({
            where,
            orderBy,
            select: {
              id: true,
              status: true,
              grossAmountMinor: true,
              counterpartyOrganizationId: true,
            },
          }),
          holds: await db.walletHold.findMany({
            where,
            orderBy,
            select: { id: true, status: true, amountMinor: true },
          }),
          legs: await db.transactionLeg.count({ where }),
          journals: await db.journal.count({ where }),
          entries: await db.ledgerEntry.count({ where }),
          settlements: await db.settlement.count({ where }),
          commissions: await db.commission.count({ where }),
          intents: await db.paymentIntent.count({ where }),
          receipts: await db.idempotencyKey.count({ where }),
          outbox: await db.outboxMessage.count({ where }),
        };
      });

    it.each(['new', 'historical'])(
      'refuses a %s PO and retries without financial effects',
      async (scenario) => {
        const key = id('edge-po');
        const terms = {
          transactionType: 'PROCUREMENT_ORDER' as const,
          businessLine: 'PROCUREMENT' as const,
          counterpartyOrganizationId: payee,
          sourceType: 'PURCHASE_ORDER',
          sourceReference: id('PO'),
        };
        const grossAmountMinor = 1_000_000n;
        if (scenario === 'historical') {
          await seedHeldOrder(harness.prisma, {
            ...terms,
            organizationId: org,
            grossAmountMinor,
            idempotencyKey: key,
          });
        }
        const before = await financialState();
        const token = await internalToken('procurement-service', { organizationId: org });
        const body = {
          ...terms,
          grossAmountMinor: grossAmountMinor.toString(),
          currency: 'IRR',
          holdFunds: true,
        };
        for (const [retryKey, payload] of [
          [key, body],
          [key, body],
          [key, { ...body, grossAmountMinor: '1' }],
          [id('edge-po'), body],
        ] as const) {
          const denied = await request(http)
            .post('/v1/transactions')
            .set('x-internal-token', token)
            .set('idempotency-key', retryKey)
            .send(payload)
            .expect(403);
          expect(denied.body).toMatchObject({
            code: 'FORBIDDEN',
            message: 'Grouped purchase order origination is disabled',
          });
          expect(await financialState()).toEqual(before);
        }
        const denied = await request(http)
          .post('/v1/transactions')
          .set('authorization', asOrg())
          .set('idempotency-key', key)
          .send(body)
          .expect(403);
        expect(denied.body).toMatchObject({
          code: 'FORBIDDEN',
          message: 'Grouped purchase order origination is disabled',
        });
        expect(await financialState()).toEqual(before);
      },
    );
  });

  // -------------------------------------------------------------------------
  // Commission configuration
  // -------------------------------------------------------------------------

  describe('a commission rule', () => {
    let rule: request.Response;
    let capped: request.Response;
    let floored: request.Response;

    async function settleHistorical(grossAmountMinor: bigint): Promise<request.Response> {
      const transaction = await seedHeldOrder(harness.prisma, {
        organizationId: org,
        counterpartyOrganizationId: payee,
        transactionType: 'PROCUREMENT_ORDER',
        businessLine: 'PROCUREMENT',
        grossAmountMinor,
      });
      await request(http)
        .post(`/v1/transactions/${transaction.id}/authorise-settlement`)
        .set('authorization', asOrg())
        .set('idempotency-key', id('edge-auth'))
        .expect(200);

      return request(http)
        .post('/v1/settlements')
        .set('authorization', asOrg())
        .set('idempotency-key', id('edge-settle'))
        .send({ transactionId: transaction.id })
        .expect(201);
    }

    beforeAll(async () => {
      // From now on: a rule is never backdated (docs/23 D-057), so it starts
      // at the database's present and prices the transactions below.
      const to = new Date(Date.now() + 86_400_000).toISOString();

      rule = await request(http)
        .post('/v1/commissions/rules')
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({
          organizationId: payee,
          businessLine: 'PROCUREMENT',
          transactionType: 'PROCUREMENT_ORDER',
          rateBasisPoints: 1000,
          // The floor and the ceiling are on the **commission**, not on the
          // transaction: a 10% rate on a tiny order still costs the platform
          // something to broker, and on a very large one it should not scale
          // without limit (docs/10 § 10.7).
          minAmountMinor: '5000',
          maxAmountMinor: '20000',
          validTo: to,
          status: 'ACTIVE',
          label: 'نمونه — نیازمند تصویب',
        })
        .expect(201);

      capped = await settleHistorical(1_000_000n);
      floored = await settleHistorical(20_000n);
    });

    it('accepts a floor, a ceiling, a window and a provenance label', () => {
      expect(rule.body.minAmountMinor).toBe('5000');
      expect(rule.body.maxAmountMinor).toBe('20000');
      expect(rule.body.validTo).not.toBeNull();
      // Demonstration data must be labelled so a sample rate can never be
      // mistaken for an approved one (ADR-023).
      expect(rule.body.label).toBe('نمونه — نیازمند تصویب');
    });

    it('refuses a disabled logistics rate before checking its dates', async () => {
      const response = await request(http)
        .post('/v1/commissions/rules')
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({
          organizationId: payee,
          businessLine: 'LOGISTICS',
          rateBasisPoints: 100,
          validFrom: new Date(Date.now() + 86_400_000).toISOString(),
          validTo: new Date().toISOString(),
        })
        .expect(403);
      expect(response.body.code).toBe('FORBIDDEN');
    });

    it('is refused when it would close before it opened', async () => {
      const response = await request(http)
        .post('/v1/commissions/rules')
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({
          organizationId: payee,
          businessLine: 'INSURANCE',
          rateBasisPoints: 100,
          validFrom: new Date(Date.now() + 86_400_000).toISOString(),
          validTo: new Date().toISOString(),
        })
        .expect(422);

      // A window that never opens is a rule that silently charges nothing.
      expect(response.body.code).toBe('BUSINESS_RULE_VIOLATION');
    });

    it('caps the 100,000 rial commission on a historical order', () => {
      expect(capped.body.commissionRuleMatched).toBe(true);
      expect(BigInt(capped.body.commissionAmountMinor)).toBe(20_000n);
      expect(BigInt(capped.body.netAmountMinor)).toBe(980_000n);
    });

    it('raises the 2,000 rial commission to the floor on a historical order', () => {
      expect(floored.body.commissionRuleMatched).toBe(true);
      expect(BigInt(floored.body.commissionAmountMinor)).toBe(5_000n);
      expect(BigInt(floored.body.netAmountMinor)).toBe(15_000n);
    });

    it('is closed from now on, never repriced, and never deleted', async () => {
      const created = await request(http)
        .post('/v1/commissions/rules')
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ organizationId: org, businessLine: 'INSURANCE', rateBasisPoints: 100 })
        .expect(201);
      const inAnHour = new Date(Date.now() + 60 * 60 * 1000).toISOString();

      const closed = await request(http)
        .patch(`/v1/commissions/rules/${created.body.id}`)
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ validTo: inAnHour })
        .expect(200);
      expect(closed.body.validTo).toBe(inAnHour);

      // Still in force, so it may be made indefinite again — a commission
      // already charged references this row, so it is never removed.
      const reopened = await request(http)
        .patch(`/v1/commissions/rules/${created.body.id}`)
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ validTo: null })
        .expect(200);
      expect(reopened.body.validTo).toBeNull();

      // A close in the past would drop the rule for work it already covered.
      const backdated = await request(http)
        .patch(`/v1/commissions/rules/${created.body.id}`)
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ validTo: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
        .expect(422);
      expect(backdated.body.code).toBe('BUSINESS_RULE_VIOLATION');

      // The rate is fixed once the rule exists: a new rate is a new rule.
      const repriced = await request(http)
        .patch(`/v1/commissions/rules/${created.body.id}`)
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ rateBasisPoints: 175 })
        .expect(400);
      expect(repriced.body.code).toBe('VALIDATION_FAILED');

      // Deactivating a rule in force ends it now (docs/23 D-057): its status
      // stays, so whatever occurred under it is still priced by it.
      const before = Date.now();
      const relabelled = await request(http)
        .patch(`/v1/commissions/rules/${created.body.id}`)
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ status: 'INACTIVE', label: 'بازبینی‌شده' })
        .expect(200);
      expect(relabelled.body.rateBasisPoints).toBe(100);
      expect(relabelled.body.status).toBe('ACTIVE');
      expect(new Date(relabelled.body.validTo).getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(new Date(relabelled.body.validTo).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      expect(relabelled.body.label).toBe('بازبینی‌شده');
    });

    it('refuses to backdate a rule, or to move or reopen one that has ended', async () => {
      // A rule inserted into the past would reprice what occurred there.
      const backdated = await request(http)
        .post('/v1/commissions/rules')
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({
          organizationId: org,
          businessLine: 'INSURANCE',
          rateBasisPoints: 90,
          validFrom: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
          validTo: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        })
        .expect(422);
      expect(backdated.body.code).toBe('BUSINESS_RULE_VIOLATION');

      // The previous test ended this organization's INSURANCE rule now, so a
      // new one may start; ended in its turn, it is past moving.
      const ended = await request(http)
        .post('/v1/commissions/rules')
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ organizationId: org, businessLine: 'INSURANCE', rateBasisPoints: 90 })
        .expect(201);
      await request(http)
        .patch(`/v1/commissions/rules/${ended.body.id}`)
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ status: 'INACTIVE' })
        .expect(200);

      // Reopening it would pull occurrences decided under another rule back
      // under this one.
      const reopened = await request(http)
        .patch(`/v1/commissions/rules/${ended.body.id}`)
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ validTo: null })
        .expect(422);
      expect(reopened.body.code).toBe('BUSINESS_RULE_VIOLATION');
    });

    it('answers 404 for a rule that does not exist', async () => {
      await request(http)
        .patch('/v1/commissions/rules/CMR_0000000000000000000000000')
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ status: 'INACTIVE' })
        .expect(404);
    });

    it('lists enabled rules when no type is named', async () => {
      const partsRule = await request(http)
        .post('/v1/commissions/rules')
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({ organizationId: org, businessLine: 'PARTS', rateBasisPoints: 100 })
        .expect(201);
      const all = await request(http)
        .get('/v1/commissions/rules')
        .set('authorization', asOrg())
        .expect(200);
      expect(all.body.items).toContainEqual(expect.objectContaining({ id: partsRule.body.id }));
      expect(all.body.items).not.toContainEqual(
        expect.objectContaining({ businessLine: 'LOGISTICS' }),
      );
    });

    it('pages the charges', async () => {
      // Two settlements above charged this organization, so there is a second
      // page to reach.
      const first = await request(http)
        .get('/v1/commissions?limit=1')
        .set('authorization', asPayee())
        .expect(200);
      expect(first.body.items).toHaveLength(1);

      // The cursor is the last item's id. Unlike the other collections this
      // one does not return a `nextCursor`, so a client has to supply it — the
      // paging still works, and this asserts that it does.
      const second = await request(http)
        .get(`/v1/commissions?limit=1&cursor=${first.body.items[0].id}`)
        .set('authorization', asPayee())
        .expect(200);
      expect(second.body.items).toHaveLength(1);
      expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
    });
  });

  // -------------------------------------------------------------------------
  // Reward configuration
  // -------------------------------------------------------------------------

  describe('a reward rule', () => {
    /**
     * A fresh rule per test.
     *
     * Not a `let` filled in by the first case: CI runs this suite a second
     * time under `--testNamePattern`, and the pattern matches "capped" but not
     * "accepts", so the shared value would be `undefined` and the PATCH would
     * hit `/rules/undefined`. A test that only passes when its neighbour ran
     * first is exactly what AGENTS.md § 5 forbids — and this is how it was
     * caught.
     */
    async function createRule(): Promise<string> {
      const created = await request(http)
        .post('/v1/rewards/rules')
        .set('authorization', asSystem())
        .set('idempotency-key', id('api-reward-rule'))
        .send({
          organizationId: org,
          triggerEvent: 'USAGE_RECORDED',
          rewardType: 'POINTS',
          points: 12,
          creditPerPointMinor: '1000',
          periodCap: 500,
          periodType: 'MONTH',
          label: 'نمونه — نیازمند تصویب',
        })
        .expect(201);
      return created.body.id as string;
    }

    it('accepts every optional field the schema offers', async () => {
      const created = await request(http)
        .post('/v1/rewards/rules')
        .set('authorization', asSystem())
        .set('idempotency-key', id('api-reward-rule'))
        .send({
          organizationId: org,
          triggerEvent: 'USAGE_RECORDED',
          rewardType: 'POINTS',
          points: 12,
          creditPerPointMinor: '1000',
          periodCap: 500,
          periodType: 'MONTH',
          condition: { all: [{ field: 'assetId', op: 'present' }] },
          validFrom: new Date(Date.now() - 3600_000).toISOString(),
          validTo: new Date(Date.now() + 86_400_000).toISOString(),
          status: 'ACTIVE',
          label: 'نمونه — نیازمند تصویب',
        })
        .expect(201);

      // With a conversion rate set, a grant stops being a display number and
      // becomes a recorded platform expense (ADR-033).
      expect(created.body.creditPerPointMinor).toBe('1000');
      expect(created.body.periodCap).toBe(500);
    });

    it('keeps its terms, and is closed, relabelled and reopened one field at a time', async () => {
      const ruleId = await createRule();

      // The terms a grant is computed from are fixed once the rule exists:
      // edited, they reached back to occurrences not yet granted. A new term is
      // a new rule — which is also how docs/24 Q-09 is answered.
      for (const terms of [{ points: 20 }, { creditPerPointMinor: '2000' }, { periodCap: 100 }]) {
        const refused = await request(http)
          .patch(`/v1/rewards/rules/${ruleId}`)
          .set('authorization', asSystem())
          .set('idempotency-key', id('reward-patch'))
          .send(terms)
          .expect(400);
        expect(refused.body.code).toBe('VALIDATION_FAILED');
      }

      const closed = await request(http)
        .patch(`/v1/rewards/rules/${ruleId}`)
        .set('authorization', asSystem())
        .set('idempotency-key', id('reward-patch'))
        .send({
          validTo: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          status: 'INACTIVE',
          label: 'بازبینی‌شده',
        })
        .expect(200);
      expect(closed.body.status).toBe('INACTIVE');
      expect(closed.body.label).toBe('بازبینی‌شده');

      const reopened = await request(http)
        .patch(`/v1/rewards/rules/${ruleId}`)
        .set('authorization', asSystem())
        .set('idempotency-key', id('reward-patch'))
        .send({ validTo: null })
        .expect(200);
      expect(reopened.body.validTo).toBeNull();

      const backdated = await request(http)
        .patch(`/v1/rewards/rules/${ruleId}`)
        .set('authorization', asSystem())
        .set('idempotency-key', id('reward-patch'))
        .send({ validTo: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
        .expect(422);
      expect(backdated.body.code).toBe('BUSINESS_RULE_VIOLATION');
    });

    it('refuses terms whose single grant would exceed a BIGINT, as a 400', async () => {
      // Each factor fits; the product does not. Refused where the terms are
      // set, since they never change (economic batch 2, item d).
      const refused = await request(http)
        .post('/v1/rewards/rules')
        .set('authorization', asSystem())
        .set('idempotency-key', id('api-reward-rule'))
        .send({
          organizationId: org,
          triggerEvent: 'USAGE_RECORDED',
          rewardType: 'POINTS',
          points: 1_000_000,
          creditPerPointMinor: '9223372036854775',
        })
        .expect(400);
      expect(refused.body.code).toBe('VALIDATION_FAILED');
    });

    it('answers 404 for a rule that does not exist, and lists all triggers', async () => {
      await request(http)
        .patch('/v1/rewards/rules/RWR_0000000000000000000000000')
        .set('authorization', asSystem())
        .set('idempotency-key', id('reward-patch'))
        .send({ status: 'INACTIVE' })
        .expect(404);

      const all = await request(http)
        .get('/v1/rewards/rules')
        .set('authorization', asOrg())
        .expect(200);
      expect(all.body.items.length).toBeGreaterThan(0);
    });
  });

  // -------------------------------------------------------------------------
  // Amounts past what a BIGINT column holds (economic batch 2, item d)
  // -------------------------------------------------------------------------

  describe('an amount no column can store', () => {
    const PAST_BIGINT = '9223372036854775808';

    it('is a 400 on a top-up, not a 500 from the database', async () => {
      const wallet = await request(http).get('/v1/wallets/me').set('authorization', asOrg());
      const refused = await request(http)
        .post(`/v1/wallets/${wallet.body.id}/top-up`)
        .set('authorization', asOrg())
        .set('idempotency-key', id('edge-huge'))
        .send({ amountMinor: PAST_BIGINT })
        .expect(400);
      expect(refused.body.code).toBe('VALIDATION_FAILED');
    });

    it('is a 400 on a transaction, and on a commission floor', async () => {
      const transaction = await request(http)
        .post('/v1/transactions')
        .set(
          'x-internal-token',
          await internalToken('marketplace-service', { organizationId: org }),
        )
        .set('idempotency-key', id('edge-huge-txn'))
        .send({
          transactionType: 'MARKETPLACE_ORDER',
          sourceType: 'ORDER',
          sourceReference: id('ORD'),

          counterpartyOrganizationId: payee,
          grossAmountMinor: '9'.repeat(30),
          currency: 'IRR',
        })
        .expect(400);
      expect(transaction.body.code).toBe('VALIDATION_FAILED');

      const rule = await request(http)
        .post('/v1/commissions/rules')
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({
          organizationId: org,
          businessLine: 'PARTS',
          transactionType: 'MARKETPLACE_ORDER',
          rateBasisPoints: 100,
          minAmountMinor: PAST_BIGINT,
        })
        .expect(400);
      expect(rule.body.code).toBe('VALIDATION_FAILED');
    });
  });

  // -------------------------------------------------------------------------
  // Refunds
  // -------------------------------------------------------------------------

  describe('a top-up refund', () => {
    it('is refused for a payment that never captured', async () => {
      const wallet = await request(http).get('/v1/wallets/me').set('authorization', asOrg());

      const failed = await request(http)
        .post(`/v1/wallets/${wallet.body.id}/top-up`)
        .set('authorization', asOrg())
        .set('idempotency-key', id('edge-failed-topup'))
        .send({ amountMinor: '4000', instrument: 'fail:INSUFFICIENT_FUNDS' })
        .expect(201);

      const response = await request(http)
        .post(`/v1/payment-intents/${failed.body.paymentIntentId}/refund`)
        .set('authorization', asPlatform())
        .set('idempotency-key', id('edge-refund-failed'))
        .send({ reason: 'attempting to refund a payment that never captured' })
        .expect(409);

      // There is nothing to return. Posting a reversal of a journal that was
      // never written would credit money the platform never received.
      expect(response.body.code).toBe('INVALID_STATE_TRANSITION');
    });

    it('is refused a second time', async () => {
      const wallet = await request(http).get('/v1/wallets/me').set('authorization', asOrg());

      const topUp = await request(http)
        .post(`/v1/wallets/${wallet.body.id}/top-up`)
        .set('authorization', asOrg())
        .set('idempotency-key', id('edge-once'))
        .send({ amountMinor: '6000' })
        .expect(201);

      await request(http)
        .post(`/v1/payment-intents/${topUp.body.paymentIntentId}/refund`)
        .set('authorization', asPlatform())
        .set('idempotency-key', id('edge-once-refund'))
        .send({ reason: 'the first refund, which must succeed' })
        .expect(200);

      await request(http)
        .post(`/v1/payment-intents/${topUp.body.paymentIntentId}/refund`)
        .set('authorization', asPlatform())
        .set('idempotency-key', id('edge-once-refund-again'))
        .send({ reason: 'the second refund, which must not' })
        .expect(409);
    });

    it('answers 404 for a payment intent in another organization', async () => {
      const wallet = await request(http).get('/v1/wallets/me').set('authorization', asOrg());
      const topUp = await request(http)
        .post(`/v1/wallets/${wallet.body.id}/top-up`)
        .set('authorization', asOrg())
        .set('idempotency-key', id('edge-foreign'))
        .send({ amountMinor: '3000' })
        .expect(201);

      await request(http)
        .post(`/v1/payment-intents/${topUp.body.paymentIntentId}/refund`)
        .set('authorization', `Bearer ${admin(payee, ['UNION_ADMIN'])}`)
        .set('idempotency-key', id('edge-foreign-refund'))
        .send({ reason: 'a platform administrator of another organization' })
        .expect(404);
    });

    it('pages the payment intents it produced', async () => {
      const first = await request(http)
        .get('/v1/payment-intents?limit=1')
        .set('authorization', asOrg())
        .expect(200);
      expect(first.body.items).toHaveLength(1);

      if (first.body.nextCursor) {
        const second = await request(http)
          .get(`/v1/payment-intents?limit=1&cursor=${first.body.nextCursor}`)
          .set('authorization', asOrg())
          .expect(200);
        expect(second.body.items[0]?.id).not.toBe(first.body.items[0].id);
      }
    });
  });

  // -------------------------------------------------------------------------
  // A wallet that is not ACTIVE
  // -------------------------------------------------------------------------

  describe('a frozen wallet', () => {
    let walletId: string;

    beforeAll(async () => {
      const wallet = await request(http)
        .get('/v1/wallets/me')
        .set('authorization', `Bearer ${admin(frozen)}`)
        .expect(200);
      walletId = wallet.body.id;

      // Written directly, because there is no endpoint that freezes a wallet:
      // it is an operator action the platform does not expose yet. The state
      // exists in the schema and every money-moving path checks it, so the
      // check has to be exercised from the state rather than from an API that
      // would have to be invented to reach it.
      await runUnscoped('the edge-case suite freezes a wallet it owns', () =>
        harness.prisma.client.wallet.update({
          where: { id: walletId },
          data: { status: 'FROZEN' },
        }),
      );
    });

    it('takes no money in', async () => {
      const response = await request(http)
        .post(`/v1/wallets/${walletId}/top-up`)
        .set('authorization', `Bearer ${admin(frozen)}`)
        .set('idempotency-key', id('edge-frozen-topup'))
        .send({ amountMinor: '1000' })
        .expect(422);

      expect(response.body.code).toBe('BUSINESS_RULE_VIOLATION');
    });

    it('lets no money out', async () => {
      const response = await request(http)
        .post('/v1/transactions')
        .set(
          'x-internal-token',
          await internalToken('marketplace-service', { organizationId: frozen }),
        )
        .set('idempotency-key', id('edge-frozen-hold'))
        .send({
          transactionType: 'MARKETPLACE_ORDER',
          sourceType: 'ORDER',
          sourceReference: id('ORD'),
          holdNotAfter: ORDER_HOLD_DEADLINE,
          counterpartyOrganizationId: payee,
          grossAmountMinor: '1000',
          currency: 'IRR',
          holdFunds: true,
        })
        .expect(422);

      expect(response.body.code).toBe('BUSINESS_RULE_VIOLATION');
    });
  });

  // -------------------------------------------------------------------------
  // Paging the ledger
  // -------------------------------------------------------------------------

  it('pages an account statement, and never repeats an entry across pages', async () => {
    const accounts = await request(http)
      .get('/v1/ledger/accounts')
      .set('authorization', asOrg())
      .expect(200);
    const wallet = accounts.body.items.find(
      (account: { purpose: string }) => account.purpose === 'WALLET',
    );

    const first = await request(http)
      .get(`/v1/ledger/accounts/${wallet.id}/entries?limit=2`)
      .set('authorization', asOrg())
      .expect(200);
    expect(first.body.items.length).toBeLessThanOrEqual(2);

    if (first.body.hasMore) {
      expect(first.body.nextCursor).toBeTruthy();
      const second = await request(http)
        .get(`/v1/ledger/accounts/${wallet.id}/entries?limit=2&cursor=${first.body.nextCursor}`)
        .set('authorization', asOrg())
        .expect(200);

      const firstIds = new Set(first.body.items.map((entry: { id: string }) => entry.id));
      for (const entry of second.body.items) expect(firstIds.has(entry.id)).toBe(false);
    }
  });

  it('reports a transaction window, and an empty one honestly', async () => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const later = new Date(Date.now() + 172_800_000).toISOString();

    const empty = await request(http)
      .get(`/v1/transactions?from=${future}&to=${later}`)
      .set('authorization', asOrg())
      .expect(200);
    expect(empty.body.items).toHaveLength(0);
    expect(empty.body.hasMore).toBe(false);
    expect(empty.body.nextCursor).toBeNull();

    const past = new Date(Date.now() - 86_400_000).toISOString();
    const now = new Date(Date.now() + 60_000).toISOString();
    const populated = await request(http)
      .get(`/v1/transactions?from=${past}&to=${now}`)
      .set('authorization', asOrg())
      .expect(200);
    expect(populated.body.items.length).toBeGreaterThan(0);
  });

  it('records an obligation dated when the business event happened, not when it was reported', async () => {
    // The commission rule is selected against `occurredAt`, so a transaction
    // recorded late is still charged the rate that was in force when it
    // occurred (docs/10 § 10.7).
    const occurredAt = new Date(Date.now() - 7 * 86_400_000).toISOString();

    const created = await request(http)
      .post('/v1/transactions')
      .set('x-internal-token', await internalToken('marketplace-service', { organizationId: org }))
      .set('idempotency-key', id('edge-backdated'))
      .send({
        transactionType: 'MARKETPLACE_ORDER',
        sourceType: 'ORDER',
        sourceReference: id('ORD'),

        counterpartyOrganizationId: payee,
        grossAmountMinor: '2000',
        occurredAt,
        holdFunds: false,
      })
      .expect(201);

    expect(new Date(created.body.occurredAt).toISOString()).toBe(occurredAt);
    // No currency given, so the platform's default applies rather than a
    // guess — and it is stated on the row rather than left implicit.
    expect(created.body.currency).toBe('IRR');
  });
});
