import { ulid } from 'ulid';
import request from 'supertest';
import type { Server } from 'node:http';
import { BUSINESS_LINES, type BusinessLine } from '@rasta/contracts';
import { runUnscoped } from '@rasta/nest-common';
import { PrismaClient } from '../src/generated/prisma';
import { INVALID_CURSOR_MESSAGE } from '../src/shared/cursor';
import { admin, apiTenant, startApi, type ApiHarness } from './api-helpers';
import { orderEnvironment, seedHeldOrder } from './historical-order';
import {
  aroundCommissionHistory,
  cleanup,
  databaseUrl,
  id,
  ownerDatabaseUrl,
  wire,
} from './helpers';

/**
 * Commission by business line (ADR-045; COM-011; docs/23 D-057), over HTTP
 * against a real PostgreSQL.
 *
 * ADR-045 Compliance asks for journal balance, idempotency and reversal per
 * line. Each enabled line is settled through the public API under its own rule,
 * at its own rate, and then:
 *
 *  - the settlement journal balances, and carries exactly the line's charge;
 *  - the same settlement replayed under its key answers the same settlement
 *    and charges nothing twice;
 *  - the charge is corrected only by a reversal entry: the row is append-only
 *    at the database (ADR-045 § 3), and the generic reversal refuses the
 *    settlement journal, naming docs/24 Q-76, which owns what reversing a
 *    settlement means — so nothing is corrected silently either way.
 *
 * Beside that: `NO_ACTIVE_RULE` is recorded and reportable rather than read as
 * a rule that computed zero (ADR-045 § 2), a line is never inferred, a rule
 * from before business lines keeps exactly its old meaning, and one
 * organization can neither see nor filter its way into another's charges and
 * negotiated rates.
 */
describe('commission by business line (ADR-045)', () => {
  let harness: ApiHarness;
  let http: Server;

  const payer = apiTenant('CBL-PAYER');
  /** Has one rule per line, each at its own rate. */
  const payee = apiTenant('CBL-PAYEE');
  /** Has no line rule at all. */
  const unpriced = apiTenant('CBL-UNPRICED');
  /** A third tenant that must see none of the above. */
  const stranger = apiTenant('CBL-STRANGER');
  /** Paged by filtered view: charges on two lines, priced and unpriced. */
  const pager = apiTenant('CBL-PAGER');

  const as = (organizationId: string) => `Bearer ${admin(organizationId)}`;
  const asSystem = () => `Bearer ${admin(payer, ['SYSTEM_ADMIN'])}`;
  const asPlatform = () => `Bearer ${admin(payer, ['UNION_ADMIN'])}`;

  /** A distinct rate per line, so a charge at a neighbour's rate cannot pass. */
  const RATE: Record<BusinessLine, number> = Object.fromEntries(
    BUSINESS_LINES.map((line, index) => [line, 100 + 25 * index]),
  ) as Record<BusinessLine, number>;

  // ADR-045 prices the business line independently of the order type.
  // Only parts and RFQ orders remain eligible for provincial settlement.
  const orderType = (line: BusinessLine): 'MARKETPLACE_ORDER' | 'PROCUREMENT_ORDER' =>
    line === 'PROCUREMENT' ? 'PROCUREMENT_ORDER' : 'MARKETPLACE_ORDER';

  // Expected scopes for orderEnvironment, independent of the production guard.
  const enabled: readonly BusinessLine[] = ['PARTS', 'PROCUREMENT', 'INSURANCE'];
  const disabled = BUSINESS_LINES.filter((line) => !enabled.includes(line));

  const GROSS = 2_000_000n;
  const ruleOf: Partial<Record<BusinessLine, string>> = {};

  beforeAll(async () => {
    harness = await startApi({ environment: orderEnvironment });
    http = harness.app.getHttpServer() as Server;

    const wallet = await request(http).get('/v1/wallets/me').set('authorization', as(payer));
    await request(http)
      .post(`/v1/wallets/${wallet.body.id}/top-up`)
      .set('authorization', as(payer))
      .set('idempotency-key', id('cbl-fund'))
      .send({ amountMinor: String(GROSS * 20n) })
      .expect(201);
    for (const organizationId of [payee, unpriced, stranger, pager]) {
      await request(http).get('/v1/wallets/me').set('authorization', as(organizationId));
    }

    // Retained rules predate the current deployment selection.
    await aroundCommissionHistory(async (tx) => {
      for (const line of disabled) {
        const rule = await tx.commissionRule.create({
          data: {
            id: id('CMR'),
            organizationId: payee,
            businessLine: line,
            rateBasisPoints: RATE[line],
            validFrom: new Date(Date.now() - 60_000),
            status: 'ACTIVE',
            createdBy: 'itest',
            updatedBy: 'itest',
          },
        });
        ruleOf[line] = rule.id;
      }
    });

    for (const line of enabled) {
      const created = await request(http)
        .post('/v1/commissions/rules')
        .set('Idempotency-Key', ulid())
        .set('authorization', asSystem())
        .send({
          organizationId: payee,
          businessLine: line,
          rateBasisPoints: RATE[line],
          label: 'نمونه — نیازمند تصویب',
        })
        .expect(201);
      ruleOf[line] = created.body.id as string;
    }
  });

  afterAll(async () => {
    await cleanup(harness.prisma, [payer, payee, unpriced, stranger, pager]);
    await harness.close();
  });

  /** Exercise authorisation, settlement and replay through HTTP on a retained hold. */
  async function settle(
    label: string,
    body: {
      transactionType: 'MARKETPLACE_ORDER' | 'PROCUREMENT_ORDER';
      businessLine?: BusinessLine;
      counterpartyOrganizationId: string;
    },
  ): Promise<{
    transactionId: string;
    settled: Record<string, string | boolean | null>;
    key: string;
  }> {
    const { id: transactionId } = await seedHeldOrder(harness.prisma, {
      ...body,
      organizationId: payer,
      grossAmountMinor: GROSS,
    });
    await request(http)
      .post(`/v1/transactions/${transactionId}/authorise-settlement`)
      .set('authorization', as(payer))
      .set('idempotency-key', id(`cbl-${label}-auth`))
      .expect(200);
    const key = id(`cbl-${label}-settle`);
    const settled = await request(http)
      .post('/v1/settlements')
      .set('authorization', as(payer))
      .set('idempotency-key', key)
      .send({ transactionId })
      .expect(201);
    return { transactionId, settled: settled.body, key };
  }

  function commissionRowsOf(transactionId: string, organizationId = payee) {
    return runUnscoped('the suite reads the commission it asserts on', () =>
      harness.prisma.client.commission.findMany({ where: { organizationId, transactionId } }),
    );
  }

  function outboxPayloads(eventName: string, aggregateId: string, organizationId = payee) {
    return runUnscoped('the suite reads the outbox it asserts on', async () =>
      (
        await harness.prisma.client.outboxMessage.findMany({
          where: { organizationId, eventName, aggregateId },
        })
      ).map((row) => (row.payload as unknown as { payload: Record<string, unknown> }).payload),
    );
  }

  function ruleState() {
    return runUnscoped(
      'check both target tenants and the acting administrator’s outbox',
      async () => {
        const organizationId = { in: [payee, stranger, payer] };
        return {
          rules: await harness.prisma.client.commissionRule.findMany({
            where: { organizationId },
            orderBy: { id: 'asc' },
          }),
          events: await harness.prisma.client.outboxMessage.findMany({
            where: { organizationId, eventName: 'COMMISSION_RULE_CHANGED' },
            select: { id: true },
            orderBy: { id: 'asc' },
          }),
        };
      },
    );
  }

  it.each(disabled)(
    'rejects %s writes and retries without changing rules or emitting events',
    async (line) => {
      const before = await ruleState();
      const createKey = ulid();
      const updateKey = ulid();
      for (let attempt = 0; attempt < 2; attempt++) {
        // The target has no rule, so an overlap cannot explain the refusal.
        const created = await request(http)
          .post('/v1/commissions/rules')
          .set('Idempotency-Key', createKey)
          .set('authorization', asSystem())
          .send({ organizationId: stranger, businessLine: line, rateBasisPoints: RATE[line] })
          .expect(403);
        const closed = await request(http)
          .patch(`/v1/commissions/rules/${ruleOf[line]}`)
          .set('Idempotency-Key', updateKey)
          .set('authorization', asSystem())
          .send({ status: 'INACTIVE' })
          .expect(403);
        expect(created.body.code).toBe('FORBIDDEN');
        expect(closed.body.code).toBe('FORBIDDEN');
        expect(await ruleState()).toEqual(before);
      }
    },
  );

  it('rejects a disabled type even on an enabled line without changing rules or emitting events', async () => {
    const before = await ruleState();
    await request(http)
      .post('/v1/commissions/rules')
      .set('Idempotency-Key', ulid())
      .set('authorization', asSystem())
      .send({
        organizationId: stranger,
        businessLine: 'PARTS',
        transactionType: 'CONSTRUCTION_STATEMENT',
        rateBasisPoints: RATE.PARTS,
      })
      .expect(403);
    expect(await ruleState()).toEqual(before);
  });

  it.each(disabled)(
    'retains the historical %s price without authorising a new settlement',
    async (line) => {
      const { id: transactionId } = await seedHeldOrder(harness.prisma, {
        organizationId: payer,
        counterpartyOrganizationId: payee,
        transactionType: orderType(line),
        businessLine: line,
        grossAmountMinor: GROSS,
      });
      const readOrder = () =>
        runUnscoped('inspect the payer’s retained order', () =>
          harness.prisma.client.transaction.findUniqueOrThrow({
            where: { id: transactionId, organizationId: payer },
          }),
        );
      const before = await readOrder();
      expect(before).toMatchObject({
        status: 'HELD',
        pricingOutcome: 'RULE_APPLIED',
        pricingRuleId: ruleOf[line],
      });
      const { commissions } = wire(harness.prisma);
      const charge = await harness.prisma.transaction((tx) =>
        commissions.chargeFor(tx, { ...before, organizationId: payee }),
      );
      expect(charge).toMatchObject({
        ruleId: ruleOf[line],
        amountMinor: (GROSS * BigInt(RATE[line])) / 10_000n,
      });
      await request(http)
        .post(`/v1/transactions/${transactionId}/authorise-settlement`)
        .set('authorization', as(payer))
        .set('Idempotency-Key', ulid())
        .expect(403);
      expect(await readOrder()).toEqual(before);
      expect(await commissionRowsOf(transactionId)).toHaveLength(0);
    },
  );

  describe.each(enabled)('a %s transaction', (line) => {
    let transactionId: string;
    let settled: Record<string, string | boolean | null>;
    let key: string;

    beforeAll(async () => {
      ({ transactionId, settled, key } = await settle(line.toLowerCase(), {
        transactionType: orderType(line),
        businessLine: line,
        counterpartyOrganizationId: payee,
      }));
    });

    it('is charged at its own line’s rate, in basis points, and says so', async () => {
      const expected = (GROSS * BigInt(RATE[line])) / 10_000n;
      expect(settled).toMatchObject({
        commissionRuleMatched: true,
        commissionOutcome: 'RULE_APPLIED',
        businessLine: line,
        commissionAmountMinor: String(expected),
        netAmountMinor: String(GROSS - expected),
      });

      const [row] = await commissionRowsOf(transactionId);
      expect(row).toMatchObject({
        organizationId: payee,
        ruleId: ruleOf[line],
        businessLine: line,
        outcome: 'RULE_APPLIED',
        rateBasisPoints: RATE[line],
        amountMinor: expected,
      });

      const [event] = await outboxPayloads('COMMISSION_APPLIED', row!.id);
      expect(event).toMatchObject({
        ruleId: ruleOf[line],
        businessLine: line,
        outcome: 'RULE_APPLIED',
        amountMinor: String(expected),
      });
    });

    it('posts one balanced settlement journal that carries exactly that charge', async () => {
      const journal = await request(http)
        .get(`/v1/ledger/journals/${settled.journalId}`)
        .set('authorization', as(payer))
        .expect(200);
      const entries = journal.body.entries as { direction: string; amountMinor: string }[];
      const sum = (direction: string) =>
        entries
          .filter((entry) => entry.direction === direction)
          .reduce((total, entry) => total + BigInt(entry.amountMinor), 0n);
      expect(sum('DEBIT')).toBe(sum('CREDIT'));
      expect(entries.map((entry) => entry.amountMinor)).toContain(settled.commissionAmountMinor);
    });

    it('answers a replay under the same key with the same settlement, charging once', async () => {
      const replay = await request(http)
        .post('/v1/settlements')
        .set('authorization', as(payer))
        .set('idempotency-key', key)
        .send({ transactionId })
        .expect(201);
      expect(replay.body.settlementId).toBe(settled.settlementId);
      expect(replay.body.commissionAmountMinor).toBe(settled.commissionAmountMinor);
      expect(await commissionRowsOf(transactionId)).toHaveLength(1);
    });

    it('is corrected only by a reversal entry: never edited, and not silently reversed', async () => {
      // The row itself, as the service's own runtime role: refused by the
      // append-only trigger, so no code path can edit a posted charge.
      const runtime = new PrismaClient({ datasources: { db: { url: databaseUrl() } } });
      try {
        await expect(
          runtime.$executeRawUnsafe(
            'UPDATE commission SET amount_minor = 0 WHERE transaction_id = $1',
            transactionId,
          ),
        ).rejects.toThrow(/append-only/);
        await expect(
          runtime.$executeRawUnsafe(
            'DELETE FROM commission WHERE transaction_id = $1',
            transactionId,
          ),
        ).rejects.toThrow(/append-only/);
      } finally {
        await runtime.$disconnect();
      }

      // The ledger: the generic reversal refuses the settlement journal and
      // names the open question that owns settlement correction.
      const refused = await request(http)
        .post(`/v1/ledger/journals/${settled.journalId}/reverse`)
        .set('authorization', asPlatform())
        .send({ reason: `commission correction attempted on a ${line} settlement` })
        .expect(422);
      expect(refused.body.code).toBe('BUSINESS_RULE_VIOLATION');
      expect(JSON.stringify(refused.body)).toContain('Q-76');

      const [row] = await commissionRowsOf(transactionId);
      expect(row?.amountMinor).toBe(BigInt(settled.commissionAmountMinor as string));
    });
  });

  describe('when no rule is active', () => {
    it('records NO_ACTIVE_RULE — reportable, and never a rule that computed zero', async () => {
      const { transactionId, settled } = await settle('unpriced', {
        transactionType: 'MARKETPLACE_ORDER',
        businessLine: 'INSURANCE',
        counterpartyOrganizationId: unpriced,
      });
      expect(settled).toMatchObject({
        commissionRuleMatched: false,
        commissionOutcome: 'NO_ACTIVE_RULE',
        businessLine: 'INSURANCE',
        commissionAmountMinor: '0',
        netAmountMinor: String(GROSS),
      });

      const unpricedOnes = await request(http)
        .get('/v1/commissions?outcome=NO_ACTIVE_RULE&businessLine=INSURANCE')
        .set('authorization', as(unpriced))
        .expect(200);
      expect(unpricedOnes.body.items).toEqual([
        expect.objectContaining({
          transactionId,
          ruleId: null,
          outcome: 'NO_ACTIVE_RULE',
          businessLine: 'INSURANCE',
          amountMinor: '0',
        }),
      ]);
      const applied = await request(http)
        .get('/v1/commissions?outcome=RULE_APPLIED')
        .set('authorization', as(unpriced))
        .expect(200);
      expect(applied.body.items).toEqual([]);

      const detail = await request(http)
        .get(`/v1/transactions/${transactionId}`)
        .set('authorization', as(payer))
        .expect(200);
      expect(detail.body.businessLine).toBe('INSURANCE');
      expect(detail.body.commission).toMatchObject({ ruleId: null, outcome: 'NO_ACTIVE_RULE' });
    });

    it('never infers a line: a transaction sent without one is not priced by a line rule', async () => {
      // `payee` has a PARTS rule; the type alone does not make an order PARTS.
      const { settled } = await settle('no-line', {
        transactionType: 'MARKETPLACE_ORDER',
        counterpartyOrganizationId: payee,
      });
      expect(settled).toMatchObject({
        commissionOutcome: 'NO_ACTIVE_RULE',
        businessLine: null,
        commissionAmountMinor: '0',
      });
    });
  });

  it('keeps a type-only rule from before business lines to the transactions without a line', async () => {
    // As the migration leaves every existing rule: a type, no line (D-057).
    // A minute in the past, so planted around the database's refusal (#1016 r1 F1).
    const legacy = await aroundCommissionHistory((tx) =>
      tx.commissionRule.create({
        data: {
          id: id('CMR'),
          organizationId: unpriced,
          businessLine: null,
          transactionType: 'MARKETPLACE_ORDER',
          rateBasisPoints: 300,
          validFrom: new Date(Date.now() - 60_000),
          status: 'ACTIVE',
          createdBy: 'itest',
          updatedBy: 'itest',
        },
      }),
    );

    const lineless = await settle('legacy-lineless', {
      transactionType: 'MARKETPLACE_ORDER',
      counterpartyOrganizationId: unpriced,
    });
    expect(lineless.settled).toMatchObject({
      commissionOutcome: 'RULE_APPLIED',
      commissionAmountMinor: String((GROSS * 300n) / 10_000n),
    });
    expect((await commissionRowsOf(lineless.transactionId, unpriced))[0]?.ruleId).toBe(legacy.id);

    // …and it gains no new meaning: it cannot price an order with a PARTS line.
    const lined = await settle('legacy-lined', {
      transactionType: 'MARKETPLACE_ORDER',
      businessLine: 'PARTS',
      counterpartyOrganizationId: unpriced,
    });
    expect(lined.settled.commissionOutcome).toBe('NO_ACTIVE_RULE');

    // Still closable — deactivating a rule in force ends it now (docs/23
    // D-057) — and the close is recorded with the line it lacks.
    await request(http)
      .patch(`/v1/commissions/rules/${legacy.id}`)
      .set('Idempotency-Key', ulid())
      .set('authorization', asSystem())
      .send({ status: 'INACTIVE' })
      .expect(200);
    const [change] = await outboxPayloads('COMMISSION_RULE_CHANGED', legacy.id, unpriced);
    expect(change).toMatchObject({
      change: 'UPDATED',
      before: {
        businessLine: null,
        transactionType: 'MARKETPLACE_ORDER',
        status: 'ACTIVE',
        validTo: null,
      },
      after: { businessLine: null, transactionType: 'MARKETPLACE_ORDER', status: 'ACTIVE' },
    });
    expect((change?.after as { validTo: string | null }).validTo).not.toBeNull();
  });

  describe('configuring a rule', () => {
    it('requires a business line from the contract, and writes nothing without one', async () => {
      const before = await runUnscoped('the suite counts the rules it asserts on', () =>
        harness.prisma.client.commissionRule.count({ where: { organizationId: payee } }),
      );
      for (const body of [
        { organizationId: payee, transactionType: 'LOGISTICS', rateBasisPoints: 100 },
        { organizationId: payee, businessLine: 'FUEL', rateBasisPoints: 100 },
        { organizationId: payee, businessLine: 'PARTS', rateBasisPoints: 2.5 },
      ]) {
        const refused = await request(http)
          .post('/v1/commissions/rules')
          .set('Idempotency-Key', ulid())
          .set('authorization', asSystem())
          .send(body)
          .expect(400);
        expect(refused.body.code).toBe('VALIDATION_FAILED');
      }
      const after = await runUnscoped('the suite counts the rules it asserts on', () =>
        harness.prisma.client.commissionRule.count({ where: { organizationId: payee } }),
      );
      expect(after).toBe(before);
    });

    it('records the line on every rule change, in the same transaction', async () => {
      const [creation] = await outboxPayloads('COMMISSION_RULE_CHANGED', ruleOf.INSURANCE!);
      expect(creation).toMatchObject({
        change: 'CREATED',
        before: null,
        after: {
          businessLine: 'INSURANCE',
          transactionType: null,
          rateBasisPoints: RATE.INSURANCE,
        },
      });
    });

    it('lets no organization administrator write or close a rule, its own included', async () => {
      await request(http)
        .post('/v1/commissions/rules')
        .set('Idempotency-Key', ulid())
        .set('authorization', as(payee))
        .send({ organizationId: payee, businessLine: 'PARTS', rateBasisPoints: 1 })
        .expect(403);
      await request(http)
        .patch(`/v1/commissions/rules/${ruleOf.PARTS}`)
        .set('Idempotency-Key', ulid())
        .set('authorization', as(payee))
        .send({ status: 'INACTIVE' })
        .expect(403);
      await request(http)
        .patch(`/v1/commissions/rules/${ruleOf.PARTS}`)
        .set('Idempotency-Key', ulid())
        .set('authorization', as(stranger))
        .send({ status: 'INACTIVE' })
        .expect(403);
    });
  });

  describe('tenant isolation', () => {
    it('never shows another organization’s charges, whatever the filter', async () => {
      for (const query of [
        '',
        '?businessLine=PARTS',
        '?businessLine=INSURANCE',
        '?outcome=RULE_APPLIED',
        '?outcome=NO_ACTIVE_RULE',
        '?businessLine=LOGISTICS&outcome=NO_ACTIVE_RULE',
      ]) {
        const seen = await request(http)
          .get(`/v1/commissions${query}`)
          .set('authorization', as(stranger))
          .expect(200);
        expect([query, seen.body.items]).toEqual([query, []]);
      }
    });

    it('filters a tenant’s own charges by line, and only its own', async () => {
      const parts = await request(http)
        .get('/v1/commissions?businessLine=PARTS')
        .set('authorization', as(payee))
        .expect(200);
      expect(parts.body.items.length).toBeGreaterThan(0);
      for (const item of parts.body.items) {
        expect(item).toMatchObject({ organizationId: payee, businessLine: 'PARTS' });
      }
    });

    it('never shows another organization’s negotiated rate through the line filter', async () => {
      for (const line of BUSINESS_LINES) {
        const seen = await request(http)
          .get(`/v1/commissions/rules?businessLine=${line}`)
          .set('authorization', as(stranger))
          .expect(200);
        const leaked = (seen.body.items as { organizationId: string | null }[]).filter(
          (rule) => rule.organizationId !== null && rule.organizationId !== stranger,
        );
        expect([line, leaked]).toEqual([line, []]);
      }
      const own = await request(http)
        .get('/v1/commissions/rules?businessLine=PARTS')
        .set('authorization', as(payee))
        .expect(200);
      expect(own.body.items.map((rule: { id: string }) => rule.id)).toContain(ruleOf.PARTS);
      const hidden = await request(http)
        .get('/v1/commissions/rules?businessLine=CONSTRUCTION')
        .set('authorization', as(payee))
        .expect(200);
      expect(hidden.body.items).toEqual([]);
    });

    it('answers 404 for another organization’s transaction, line and charge included', async () => {
      const [row] = await runUnscoped('the suite picks a charged transaction', () =>
        harness.prisma.client.commission.findMany({
          where: { organizationId: payee, businessLine: 'PARTS' },
          take: 1,
        }),
      );
      await request(http)
        .get(`/v1/transactions/${row!.transactionId}`)
        .set('authorization', as(stranger))
        .expect(404);
    });

    it('refuses a filter outside the contract as a 400, not an empty page', async () => {
      for (const query of ['?businessLine=FUEL', '?outcome=ZERO', '?businessLine=parts']) {
        const refused = await request(http)
          .get(`/v1/commissions${query}`)
          .set('authorization', as(payee))
          .expect(400);
        expect(refused.body.code).toBe('VALIDATION_FAILED');
      }
    });
  });

  /**
   * A cursor pages the filtered view it came from (shared/cursor.ts; Codex
   * review of #308). `pager` holds charges in every combination the filters
   * separate, all applied in the same millisecond, so the order within a view
   * is decided by the id tie-break alone and a cursor from a neighbouring view
   * would land between this view's rows: accepted, it would silently skip some.
   */
  describe('paging a filtered view', () => {
    const PARTS_APPLIED = '/v1/commissions?businessLine=PARTS&outcome=RULE_APPLIED';
    /** Plainly not an id anywhere: the "does not exist" probe. */
    const MISSING = 'NOT-A-ROW-OF-ANY-LIST';

    let partsUnpriced: string;
    let insuranceUnpriced: string;
    let insuranceApplied: string;
    const partsApplied: string[] = [];

    async function commissionOf(transactionId: string): Promise<string> {
      const [row] = await commissionRowsOf(transactionId, pager);
      expect(row).toBeDefined();
      return row!.id;
    }

    async function settleFor(label: string, line: BusinessLine): Promise<string> {
      const { transactionId } = await settle(`pager-${label}`, {
        transactionType: orderType(line),
        businessLine: line,
        counterpartyOrganizationId: pager,
      });
      return commissionOf(transactionId);
    }

    function get(path: string, cursor?: string, limit = 5) {
      const query = new URLSearchParams({ limit: String(limit) });
      if (cursor) query.set('cursor', cursor);
      return request(http)
        .get(`${path}${path.includes('?') ? '&' : '?'}${query.toString()}`)
        .set('authorization', as(pager));
    }

    /** The refusal minus what differs per request whatever the cause. */
    function refusalOf(response: request.Response) {
      const {
        correlationId: _correlationId,
        traceId: _traceId,
        timestamp: _timestamp,
        path: _path,
        ...rest
      } = response.body as Record<string, unknown>;
      return { status: response.status, ...rest };
    }

    /** Walks `path` `limit` rows at a time, each cursor the last row seen. */
    async function walk(path: string, limit: number): Promise<string[]> {
      const ids: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 20; guard += 1) {
        const response = await get(path, cursor, limit).expect(200);
        const items = (response.body.items as { id: string }[]).map((item) => item.id);
        if (items.length === 0) return ids;
        ids.push(...items);
        cursor = items[items.length - 1];
      }
      throw new Error(`${path} did not end within 20 pages`);
    }

    async function allIds(path: string): Promise<string[]> {
      const response = await get(path, undefined, 100).expect(200);
      return (response.body.items as { id: string }[]).map((item) => item.id);
    }

    beforeAll(async () => {
      // Before any rule of `pager`'s: one unpriced charge on each line.
      partsUnpriced = await settleFor('parts-unpriced', 'PARTS');
      insuranceUnpriced = await settleFor('insurance-unpriced', 'INSURANCE');
      for (const line of ['PARTS', 'INSURANCE'] as const) {
        await request(http)
          .post('/v1/commissions/rules')
          .set('Idempotency-Key', ulid())
          .set('authorization', asSystem())
          .send({ organizationId: pager, businessLine: line, rateBasisPoints: RATE[line] })
          .expect(201);
      }
      for (const n of [1, 2, 3, 4]) partsApplied.push(await settleFor(`parts-${n}`, 'PARTS'));
      insuranceApplied = await settleFor('insurance-applied', 'INSURANCE');

      // One instant for all seven, by the owner connection with the append-only
      // trigger lifted inside one transaction (as helpers.ts `cleanup` does):
      // no API can set when a charge was applied, and that is the point.
      const owner = new PrismaClient({ datasources: { db: { url: ownerDatabaseUrl() } } });
      try {
        await owner.$transaction(async (tx) => {
          // ISOLATION-ALLOW-UNBOUNDED: DDL cannot carry a WHERE; bounded by this transaction.
          await tx.$executeRawUnsafe(
            'ALTER TABLE commission DISABLE TRIGGER trg_commission_append_only',
          );
          await tx.$executeRawUnsafe(
            'UPDATE commission SET applied_at = $1 WHERE organization_id = $2',
            new Date('2026-10-16T09:00:00.000Z'),
            pager,
          );
          // ISOLATION-ALLOW-UNBOUNDED: as above.
          await tx.$executeRawUnsafe(
            'ALTER TABLE commission ENABLE TRIGGER trg_commission_append_only',
          );
        });
      } finally {
        await owner.$disconnect();
      }
    });

    it('was given what it asks about: seven charges, four views, one instant', async () => {
      const rows = await runUnscoped('the suite checks its own fixture', () =>
        harness.prisma.client.commission.findMany({ where: { organizationId: pager } }),
      );
      expect(rows).toHaveLength(7);
      expect(new Set(rows.map((row) => row.appliedAt.getTime())).size).toBe(1);
      expect(
        rows
          .filter((row) => row.outcome === 'NO_ACTIVE_RULE')
          .map((row) => row.id)
          .sort(),
      ).toEqual([partsUnpriced, insuranceUnpriced].sort());
    });

    it.each([1, 2, 3])(
      'pages PARTS + RULE_APPLIED %i at a time across tied instants, skipping and repeating nothing',
      async (limit) => {
        const all = await allIds(PARTS_APPLIED);
        expect([...all].sort()).toEqual([...partsApplied].sort());
        // Tied on appliedAt, so the order is the id tie-break, descending.
        expect(all).toEqual([...all].sort().reverse());
        await expect(walk(PARTS_APPLIED, limit)).resolves.toEqual(all);
      },
    );

    it.each([
      ['/v1/commissions?businessLine=PARTS', 5],
      ['/v1/commissions?outcome=RULE_APPLIED', 5],
      ['/v1/commissions?outcome=NO_ACTIVE_RULE', 2],
      ['/v1/commissions', 7],
    ])('pages %s by its own cursors across tied instants', async (path, n) => {
      const all = await allIds(path);
      expect(all).toHaveLength(n);
      await expect(walk(path, 2)).resolves.toEqual(all);
    });

    it('refuses a cursor from another line, the outcome the same, with 400', async () => {
      // INSURANCE + RULE_APPLIED: the caller's own charge, inside the tie.
      const refused = await get(PARTS_APPLIED, insuranceApplied).expect(400);
      expect(refused.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: INVALID_CURSOR_MESSAGE }],
      });
      await get('/v1/commissions?businessLine=PARTS', insuranceApplied).expect(400);
    });

    it('refuses a cursor with another outcome, the line the same, with 400', async () => {
      const refused = await get(PARTS_APPLIED, partsUnpriced).expect(400);
      expect(refused.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: INVALID_CURSOR_MESSAGE }],
      });
      await get('/v1/commissions?outcome=RULE_APPLIED', partsUnpriced).expect(400);
      await get('/v1/commissions?outcome=NO_ACTIVE_RULE', partsApplied[0]).expect(400);
    });

    it('answers other-line, other-outcome, foreign and missing cursors identically', async () => {
      const [foreign] = await runUnscoped('the suite picks another tenant’s charge', () =>
        harness.prisma.client.commission.findMany({
          where: { organizationId: payee, businessLine: 'PARTS', outcome: 'RULE_APPLIED' },
          take: 1,
        }),
      );
      const cursors = {
        otherLine: insuranceApplied,
        otherOutcome: partsUnpriced,
        otherBoth: insuranceUnpriced,
        foreign: foreign!.id,
        missing: MISSING,
      };
      const expected = {
        status: 400,
        code: 'VALIDATION_FAILED',
        message: 'Request validation failed',
        details: [{ path: 'cursor', message: INVALID_CURSOR_MESSAGE }],
      };
      for (const [label, cursor] of Object.entries(cursors)) {
        const refusal = refusalOf(await get(PARTS_APPLIED, cursor));
        expect({ label, ...refusal }).toEqual({ label, ...expected });
        expect(JSON.stringify(refusal)).not.toContain(cursor);
      }
    });

    it('accepts a cursor of the view itself, the last one ending the list', async () => {
      const all = await allIds(PARTS_APPLIED);
      const rest = await get(PARTS_APPLIED, all[0]).expect(200);
      expect(rest.body.items.map((row: { id: string }) => row.id)).toEqual(all.slice(1));
      const end = await get(PARTS_APPLIED, all[all.length - 1]).expect(200);
      expect(end.body.items).toEqual([]);
      // A wider view contains the narrower one's rows, so their cursors page it.
      await get('/v1/commissions?businessLine=PARTS', partsUnpriced).expect(200);
      await get('/v1/commissions', insuranceApplied).expect(200);
    });
  });
});
